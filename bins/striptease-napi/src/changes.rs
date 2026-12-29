//! Change sets, snapshots and named backups on a live session (PLAN 4.6.6, 4.10, 4.6.4).
//!
//! A change set is first *simulated* on the current state: mod operations on the mod
//! list (with the separator outline), LOOT rules on the rule set, plugin operations on
//! the load order (a LOOT sort runs for real with the candidate rules). The result is the
//! preview (diffs, warnings) shown before anyone decides. Applying repeats the simulation
//! on the then current state and writes the outcome, in this order: mod list, LOOT rules,
//! plugins (after a fresh analysis when the mod list changed, so plugins of newly enabled
//! mods are known). A snapshot is taken right before; if a step fails, the snapshot is
//! restored and the change set is marked failed.
//!
//! Undo restores the snapshot of an applied change set. Restoring is a merge, not a file
//! copy: entries added since keep their place and state (see `striptease_changes::lists`).
//! Before every restore an automatic backup is taken.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

use napi::bindgen_prelude::AsyncTask;
use napi_derive::napi;
use serde_json::{Value, json};
use striptease_analysis::{AnalysisOptions, ProfileAnalysis};
use striptease_changes::lists::{self, Item, Names};
use striptease_changes::ops::{Operation, Part, Place};
use striptease_changes::rules::{LootRule, RuleSet};
use striptease_changes::snapshot::{SepRecord, Snapshot, SnapshotKind, Store};
use striptease_core::layout::{Outline, SepLayout};
use striptease_core::mod_folder::meta::ModMeta;
use striptease_core::pluginlist::PluginEntry;
use striptease_core::{EntryState, ModEntry};
use striptease_knowledge::{ChangeStatus, Knowledge};

use crate::analysis::analyze_now;
use crate::edit::{check_writable, commit, move_entries};
use crate::install::{file_key, is_plugin_file};
use crate::manage::{OrderItem, normalize, plugin_order, write_plugins};
use crate::{Job, Json, Session, err, session};

pub mod files;
mod labels;
mod local_install;

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64)
}

fn options(masterlist: Option<String>, prelude: Option<String>) -> AnalysisOptions {
    AnalysisOptions {
        masterlist: masterlist.map(PathBuf::from),
        prelude: prelude.map(PathBuf::from),
        language: "en".into(),
    }
}

fn store(s: &Session) -> Store {
    Store::new(&s.profile.instance.data_dir())
}

fn profile_dir(s: &Session) -> PathBuf {
    s.profile.instance.profile_dir(&s.profile.profile)
}

fn knowledge(s: &Session) -> napi::Result<Knowledge> {
    Knowledge::open(&s.profile.instance.data_dir()).map_err(err)
}

fn parse_ops(raw: &[Value]) -> napi::Result<Vec<Operation>> {
    raw.iter()
        .enumerate()
        .map(|(i, v)| {
            let op: Operation = serde_json::from_value(v.clone())
                .map_err(|e| err(format!("operation {}: {e}", i + 1)))?;
            op.check()
                .map_err(|e| err(format!("operation {}: {e}", i + 1)))?;
            Ok(op)
        })
        .collect()
}

// ----- mods -------------------------------------------------------------------------------

fn mod_items(entries: &[ModEntry]) -> Vec<Item> {
    entries
        .iter()
        .map(|e| Item::new(e.name.clone(), e.state != EntryState::Disabled))
        .collect()
}

fn outline(entries: &[ModEntry], layouts: &HashMap<String, SepLayout>) -> Outline {
    let names: Vec<&str> = entries.iter().map(|e| e.name.as_str()).collect();
    let is_sep: Vec<bool> = entries.iter().map(|e| e.is_separator).collect();
    Outline::build(&names, &is_sep, |i| {
        layouts.get(names[i]).cloned().unwrap_or_default()
    })
}

/// Enclosing separator titles of every entry of a mod list, outermost first; how the
/// Changes page says where a moved mod was and where it goes.
fn separator_paths<'a>(
    names: impl IntoIterator<Item = &'a str>,
    layouts: &HashMap<String, SepLayout>,
) -> Vec<Vec<String>> {
    let names: Vec<&str> = names.into_iter().collect();
    // The separator rule of `modlist.txt` (see `striptease_core::modlist`).
    let is_sep: Vec<bool> = names.iter().map(|n| n.ends_with("_separator")).collect();
    let o = Outline::build(&names, &is_sep, |i| {
        layouts.get(names[i]).cloned().unwrap_or_default()
    });
    (0..names.len())
        .map(|i| {
            let mut path: Vec<String> = o
                .ancestors(i)
                .map(|a| {
                    let n = names[a];
                    n.strip_suffix("_separator").unwrap_or(n).to_string()
                })
                .collect();
            path.reverse();
            path
        })
        .collect()
}

/// Index of a mod by name. Separators may be given without the `_separator` suffix.
fn resolve_mod(entries: &[ModEntry], name: &str) -> napi::Result<usize> {
    if let Some(i) = entries.iter().position(|e| e.name == name) {
        return Ok(i);
    }
    let sep = format!("{name}_separator");
    if let Some(i) = entries.iter().position(|e| e.name == sep) {
        return Ok(i);
    }
    let lower = name.to_lowercase();
    let similar: Vec<&str> = entries
        .iter()
        .filter(|e| e.name.to_lowercase() == lower || e.name.to_lowercase().contains(&lower))
        .map(|e| e.name.as_str())
        .take(5)
        .collect();
    Err(err(if similar.is_empty() {
        format!("no mod named \"{name}\"")
    } else {
        format!(
            "no mod named \"{name}\" (similar: {})",
            similar
                .iter()
                .map(|s| format!("\"{s}\""))
                .collect::<Vec<_>>()
                .join(", ")
        )
    }))
}

struct ModSim {
    entries: Vec<ModEntry>,
    layouts: HashMap<String, SepLayout>,
    /// Separators whose layout changed (a moved-in mod became the block's `last`).
    changed_layouts: Vec<String>,
    warnings: Vec<String>,
}

fn sim_mods(s: &Session, ops: &[Operation]) -> napi::Result<ModSim> {
    let mut entries = s.profile.entries();
    let mut layouts = s.shared.layouts_snapshot()?;
    let mut changed_layouts = Vec::new();
    let mut warnings = Vec::new();
    for op in ops {
        match op {
            Operation::EnableMods { mods, enabled, .. } => {
                for m in mods {
                    let i = resolve_mod(&entries, m)?;
                    let e = &mut entries[i];
                    if e.is_separator {
                        return Err(err(format!(
                            "\"{m}\" is a separator; enable or disable its mods instead"
                        )));
                    }
                    if e.state == EntryState::Unmanaged {
                        warnings.push(format!(
                            "\"{m}\" is a game file entry and cannot be switched"
                        ));
                        continue;
                    }
                    e.state = if *enabled {
                        EntryState::Enabled
                    } else {
                        EntryState::Disabled
                    };
                }
            }
            Operation::MoveMods { mods, to, .. } => {
                let o = outline(&entries, &layouts);
                let mut sel = Vec::with_capacity(mods.len());
                for m in mods {
                    sel.push(resolve_mod(&entries, m)?);
                }
                let place = to.mod_place().map_err(err)?;
                let target = match place {
                    Place::After(x) | Place::Before(x) => {
                        let j = resolve_mod(&entries, x)?;
                        if sel.contains(&j) {
                            return Err(err(format!("cannot move \"{x}\" relative to itself")));
                        }
                        if matches!(place, Place::After(_)) {
                            j + 1
                        } else {
                            j
                        }
                    }
                    Place::Into(x) => {
                        let j = resolve_mod(&entries, x)?;
                        if !o.is_sep[j] {
                            return Err(err(format!("\"{x}\" is not a separator")));
                        }
                        let sep_name = entries[j].name.clone();
                        // A block that ends at an explicit `last` member grows to the
                        // moved items (as the mod list's "Move into" does).
                        if layouts.get(&sep_name).is_some_and(|l| l.last.is_some()) {
                            let mut moved: Vec<usize> = sel.clone();
                            moved.sort_unstable();
                            if let Some(&last) = moved.last() {
                                let l = layouts.entry(sep_name.clone()).or_default();
                                l.last = Some(entries[last].name.clone());
                                if !changed_layouts.contains(&sep_name) {
                                    changed_layouts.push(sep_name);
                                }
                            }
                        }
                        o.block_end[j] as usize
                    }
                };
                entries = move_entries(&entries, &o, &sel, target, None);
                striptease_core::modlist::renumber(&mut entries);
            }
            _ => {}
        }
    }
    Ok(ModSim {
        entries,
        layouts,
        changed_layouts,
        warnings,
    })
}

// ----- plugins ----------------------------------------------------------------------------

/// By the file name alone; the header is only known once the plugin is analyzed.
fn loads_as_master(name: &str) -> bool {
    let l = name.to_lowercase();
    l.ends_with(".esm") || l.ends_with(".esl")
}

/// The load order with the plugins `names` switched on.
fn with_active(order: &[OrderItem], names: &[&String]) -> Vec<OrderItem> {
    let wanted: HashSet<String> = names.iter().map(|n| n.to_lowercase()).collect();
    let mut out = clone_order(order);
    for o in &mut out {
        if !o.entry.implicit && wanted.contains(&o.entry.name.to_lowercase()) {
            o.entry.active = true;
        }
    }
    out
}

fn plugin_items(order: &[OrderItem]) -> Vec<Item> {
    order
        .iter()
        .map(|o| Item::new(o.entry.name.clone(), o.entry.active))
        .collect()
}

fn resolve_plugin(order: &[OrderItem], name: &str) -> napi::Result<usize> {
    let lower = name.to_lowercase();
    order
        .iter()
        .position(|o| o.entry.name.to_lowercase() == lower)
        .ok_or_else(|| err(format!("no plugin named \"{name}\" in the load order")))
}

/// Plugin files at the top of the mods' folders that the load order does not list yet
/// (mods the change set enables): `(name, loads as master)`.
fn plugins_of_mods(s: &Session, mods: &[String], known: &HashSet<String>) -> Vec<(String, bool)> {
    let mut out = Vec::new();
    for m in mods {
        let Ok(rd) = fs::read_dir(s.profile.instance.mod_path(m)) else {
            continue;
        };
        for e in rd.flatten() {
            let Ok(n) = e.file_name().into_string() else {
                continue;
            };
            if e.file_type().is_ok_and(|t| t.is_file())
                && is_plugin_file(&n)
                && !known.contains(&n.to_lowercase())
            {
                let master = loads_as_master(&n);
                out.push((n, master));
            }
        }
    }
    out
}

struct PluginSim {
    order: Vec<OrderItem>,
    warnings: Vec<String>,
}

fn clone_order(order: &[OrderItem]) -> Vec<OrderItem> {
    order
        .iter()
        .map(|o| OrderItem {
            entry: o.entry.clone(),
            master: o.master,
        })
        .collect()
}

fn sim_plugins(
    s: &Session,
    a: &ProfileAnalysis,
    base: &[OrderItem],
    ops: &[Operation],
    userlist: Option<&Path>,
    opts: &AnalysisOptions,
) -> napi::Result<PluginSim> {
    let mut order = clone_order(base);
    let mut warnings = Vec::new();
    for op in ops {
        match op {
            Operation::ActivatePlugins {
                plugins, active, ..
            } => {
                for p in plugins {
                    let i = resolve_plugin(&order, p)?;
                    if order[i].entry.implicit {
                        warnings.push(format!(
                            "{p} is always loaded by the game and cannot be switched"
                        ));
                        continue;
                    }
                    order[i].entry.active = *active;
                }
            }
            Operation::MovePlugins { plugins, to, .. } => {
                let mut wanted = HashSet::new();
                for p in plugins {
                    let i = resolve_plugin(&order, p)?;
                    if order[i].entry.implicit {
                        return Err(err(format!("{p} is loaded by the game at a fixed place")));
                    }
                    wanted.insert(order[i].entry.name.to_lowercase());
                }
                let place = to.plugin_place().map_err(err)?;
                let (anchor, after) = match place {
                    Place::After(x) => (x, true),
                    Place::Before(x) => (x, false),
                    Place::Into(_) => unreachable!("plugin_place never returns Into"),
                };
                let j = resolve_plugin(&order, anchor)?;
                if wanted.contains(&order[j].entry.name.to_lowercase()) {
                    return Err(err(format!("cannot move {anchor} relative to itself")));
                }
                let target = if after { j + 1 } else { j };
                let before = order
                    .iter()
                    .take(target)
                    .filter(|p| wanted.contains(&p.entry.name.to_lowercase()))
                    .count();
                let (moved, mut rest): (Vec<_>, Vec<_>) = order
                    .into_iter()
                    .partition(|p| wanted.contains(&p.entry.name.to_lowercase()));
                let at = (target - before).min(rest.len());
                rest.splice(at..at, moved);
                order = normalize(rest);
                // The game loads masters first: report moves that could not happen.
                let pos_anchor = resolve_plugin(&order, anchor)?;
                for p in plugins {
                    let pos = resolve_plugin(&order, p)?;
                    if (after && pos < pos_anchor) || (!after && pos > pos_anchor) {
                        warnings.push(format!(
                            "{p} cannot load {} {anchor}: masters always load before other plugins",
                            if after { "after" } else { "before" }
                        ));
                    }
                }
            }
            Operation::LootSort { .. } => {
                let input: Vec<(String, bool)> = order
                    .iter()
                    .map(|p| (p.entry.name.clone(), p.entry.active))
                    .collect();
                let sorted = striptease_analysis::loot_sort_with(
                    &s.profile,
                    a,
                    opts,
                    Some(&input),
                    userlist,
                )
                .map_err(|e| err(format!("LOOT sort failed: {e}")))?;
                let implicit: HashSet<String> = order
                    .iter()
                    .filter(|p| p.entry.implicit)
                    .map(|p| p.entry.name.to_lowercase())
                    .collect();
                let sorted: Vec<String> = sorted
                    .into_iter()
                    .filter(|n| !implicit.contains(&n.to_lowercase()))
                    .collect();
                let current: Vec<String> = order.iter().map(|p| p.entry.name.clone()).collect();
                let merged = crate::edit::merge_order(&current, &sorted, |n| n.to_lowercase());
                let mut by_name: HashMap<String, OrderItem> = order
                    .into_iter()
                    .map(|p| (p.entry.name.to_lowercase(), p))
                    .collect();
                order = normalize(
                    merged
                        .iter()
                        .filter_map(|n| by_name.remove(&n.to_lowercase()))
                        .collect(),
                );
            }
            _ => {}
        }
    }
    Ok(PluginSim { order, warnings })
}

/// Masters that are inactive or load later, per active plugin: `"x.esp needs y.esm"`.
fn master_problems(a: &ProfileAnalysis, order: &[OrderItem]) -> HashSet<String> {
    let masters: HashMap<String, &Vec<String>> = a
        .plugins
        .plugins
        .iter()
        .map(|p| (p.name.to_lowercase(), &p.masters))
        .collect();
    let mut seen: HashSet<String> = HashSet::new();
    let mut out = HashSet::new();
    for o in order {
        let k = o.entry.name.to_lowercase();
        if o.entry.active {
            for m in masters.get(&k).map(|v| v.as_slice()).unwrap_or_default() {
                if !seen.contains(&m.to_lowercase()) {
                    out.insert(format!(
                        "{} needs the master {m} active and loaded before it",
                        o.entry.name
                    ));
                }
            }
            seen.insert(k);
        }
    }
    out
}

// ----- rules ------------------------------------------------------------------------------

/// Checks group names against the masterlist (when one is available).
fn check_groups(
    s: &Session,
    a: &ProfileAnalysis,
    opts: &AnalysisOptions,
    added: &[LootRule],
) -> napi::Result<()> {
    let wanted: Vec<&str> = added.iter().filter_map(|r| r.group.as_deref()).collect();
    if wanted.is_empty() || opts.masterlist.is_none() {
        return Ok(());
    }
    let groups = striptease_analysis::loot_groups(&s.profile, a.variant, opts).map_err(err)?;
    for g in wanted {
        if !groups.iter().any(|x| x.name == g) {
            return Err(err(format!(
                "LOOT has no group \"{g}\" (see the groups listed by loot_rules)"
            )));
        }
    }
    Ok(())
}

// ----- preview ----------------------------------------------------------------------------

fn analysis_of(
    s: &Arc<Session>,
    handle: u32,
    opts: &AnalysisOptions,
) -> napi::Result<Arc<ProfileAnalysis>> {
    analyze_now(s, handle, opts, false)
}

/// Simulates `ops` on the current state and returns the preview JSON.
fn compute_preview(
    handle: u32,
    ops: &[Operation],
    actor: &str,
    opts: &AnalysisOptions,
) -> napi::Result<Value> {
    let s = session(handle)?;
    let mut warnings: Vec<String> = Vec::new();
    let modsim = sim_mods(&s, ops)?;
    warnings.extend(modsim.warnings.iter().cloned());
    let before_mods = s.profile.entries();
    let mut mod_diff = lists::diff(
        &mod_items(&before_mods),
        &mod_items(&modsim.entries),
        Names::Exact,
    );
    mod_diff.locate_moves(
        &separator_paths(
            before_mods.iter().map(|e| e.name.as_str()),
            &s.shared.layouts_snapshot()?,
        ),
        &separator_paths(
            modsim.entries.iter().map(|e| e.name.as_str()),
            &modsim.layouts,
        ),
    );

    let installs = local_install::plan_all(&s, ops)?;
    let new_plugins: Vec<&String> = installs.iter().flat_map(|i| &i.new_plugins).collect();

    let needs_plugins = !new_plugins.is_empty()
        || ops
            .iter()
            .any(|o| matches!(o.part(), Part::Plugins | Part::Rules));
    let mut plugin_diff = lists::ListDiff::default();
    let mut rules_added: Vec<LootRule> = Vec::new();
    let mut rules_removed: Vec<String> = Vec::new();
    let mut loot_sorted = false;
    if needs_plugins || !mod_diff.disabled.is_empty() {
        let a = analysis_of(&s, handle, opts)?;
        let base = plugin_order(&s)?;
        let mut known: HashSet<String> = base.iter().map(|o| o.entry.name.to_lowercase()).collect();
        // Plugins of mods this set enables or installs are not in the load order yet.
        let mut extra = plugins_of_mods(&s, &mod_diff.enabled, &known);
        extra.extend(
            new_plugins
                .iter()
                .filter(|n| !known.contains(&n.to_lowercase()))
                .map(|n| ((*n).clone(), loads_as_master(n))),
        );
        let mut base = base;
        for (name, master) in &extra {
            known.insert(name.to_lowercase());
            base.push(OrderItem {
                entry: PluginEntry {
                    name: name.clone(),
                    active: false,
                    implicit: false,
                },
                master: *master,
            });
        }
        let base = normalize(base);

        // Plugins that stop loading because their mod is disabled.
        let disabled: HashSet<&str> = mod_diff.disabled.iter().map(String::as_str).collect();
        for p in &a.plugins.plugins {
            if p.active && p.origin.as_deref().is_some_and(|o| disabled.contains(o)) {
                warnings.push(format!(
                    "{} no longer loads: its mod {} is disabled",
                    p.name,
                    p.origin.as_deref().unwrap_or_default()
                ));
            }
        }

        let data_dir = s.profile.instance.data_dir();
        let current_rules = RuleSet::load(&data_dir).map_err(err)?;
        let rulesim = current_rules
            .apply(ops, &known, actor, None, now_ms())
            .map_err(err)?;
        warnings.extend(rulesim.warnings);
        check_groups(&s, &a, opts, &rulesim.added)?;
        rules_added = rulesim.added;
        rules_removed = rulesim.removed;

        if !new_plugins.is_empty() || ops.iter().any(|o| o.part() == Part::Plugins) {
            // A LOOT sort sees the candidate rules.
            let preview_list = data_dir.join("loot-userlist.preview.yaml");
            let userlist = if ops.iter().any(|o| o.part() == Part::Rules) {
                if rulesim.rules.rules.is_empty() {
                    None
                } else {
                    fs::create_dir_all(&data_dir).map_err(err)?;
                    fs::write(&preview_list, rulesim.rules.to_yaml()).map_err(err)?;
                    Some(preview_list.clone())
                }
            } else {
                Some(striptease_analysis::userlist_path(&s.profile.instance))
            };
            let start = with_active(&base, &new_plugins);
            let sim = sim_plugins(&s, &a, &start, ops, userlist.as_deref(), opts);
            let _ = fs::remove_file(&preview_list);
            let sim = sim?;
            warnings.extend(sim.warnings);
            if ops.iter().any(|o| matches!(o, Operation::LootSort { .. })) {
                loot_sorted = true;
                if !extra.is_empty() {
                    warnings.push(
                        "The LOOT preview leaves out plugins of mods this change set enables or installs; applying sorts them too."
                            .into(),
                    );
                }
            }
            let new_problems = master_problems(&a, &sim.order);
            let old_problems = master_problems(&a, &base);
            let mut fresh: Vec<String> = new_problems.difference(&old_problems).cloned().collect();
            fresh.sort();
            warnings.extend(fresh);
            plugin_diff = lists::diff(
                &plugin_items(&base),
                &plugin_items(&sim.order),
                Names::IgnoreCase,
            );
        }
    }
    let mut updates: Vec<Value> = Vec::new();
    let downloads = if ops.iter().any(|o| o.part() == Part::Update) {
        crate::install::download_index(&s.profile.instance.downloads_dir)
    } else {
        HashMap::new()
    };
    for op in ops {
        if let Operation::UpdateMod {
            mod_name,
            mod_id,
            file_id,
            version,
            risk,
            reason,
        } = op
        {
            let i = resolve_mod(&before_mods, mod_name)?;
            let m = &s.profile.mods[i];
            if m.is_separator {
                return Err(err(format!("\"{mod_name}\" is a separator")));
            }
            if m.meta.mod_id.is_some_and(|id| id != *mod_id) {
                warnings.push(format!(
                    "{mod_name} is Nexus mod {} in meta.ini, the update names mod {mod_id}",
                    m.meta.mod_id.unwrap_or_default()
                ));
            }
            let downloaded = downloads.get(&(*mod_id, *file_id)).cloned();
            updates.push(json!({
                "mod": mod_name,
                "modId": mod_id,
                "fileId": file_id,
                "from": m.meta.shown_version(),
                "to": version,
                "risk": risk,
                "reason": reason,
                "downloaded": downloaded,
                "enabled": m.origin.is_some(),
            }));
        }
    }
    warnings.extend(installs.iter().flat_map(|i| i.warnings.iter().cloned()));
    let installs: Vec<&Value> = installs.iter().map(|i| &i.row).collect();
    let planned_labels = labels::plan(&s, ops)?;
    warnings.extend(labels::unchanged(&planned_labels));
    let label_rows = labels::preview(&s, &planned_labels);
    let edits = files::plan(&s, ops)?;
    warnings.extend(files::warnings(&s, ops, &edits)?);
    let size = mod_diff.size()
        + plugin_diff.size()
        + rules_added.len()
        + rules_removed.len()
        + updates.len()
        + installs.len()
        + label_rows.len()
        + edits.len();
    let deactivates = !mod_diff.disabled.is_empty() || !plugin_diff.disabled.is_empty();
    Ok(json!({
        "mods": mod_diff,
        "plugins": plugin_diff,
        "rules": { "added": rules_added, "removed": rules_removed },
        "updates": updates,
        "installs": installs,
        "labels": label_rows,
        "files": files::preview(&edits),
        "layoutChanges": modsim.changed_layouts,
        "warnings": warnings,
        "size": size,
        "deactivates": deactivates,
        "lootSorted": loot_sorted,
        "computedAt": now_ms(),
        "profileGeneration": s.generation,
    }))
}

/// What is installed now, to tell which updates an apply left (installer choices, failed
/// downloads) were installed since: by a later change set, the downloads panel or MO2.
/// Worked out when change sets are read, so it also holds after an undo.
struct Installed<'a> {
    by_name: HashMap<String, &'a ModMeta>,
    files: HashSet<String>,
}

impl<'a> Installed<'a> {
    fn new(s: &'a Session) -> Self {
        let mods = s.profile.mods.iter().filter(|m| !m.is_separator);
        Installed {
            by_name: mods
                .clone()
                .map(|m| (m.name.to_lowercase(), &m.meta))
                .collect(),
            files: mods
                .map(|m| file_key(&m.meta.installation_file))
                .filter(|f| !f.is_empty())
                .collect(),
        }
    }

    /// The update's archive is installed (under any name), or the mod has this file of
    /// the Nexus page or a newer one.
    fn has(&self, update: &Value) -> bool {
        let text = |k: &str| update.get(k).and_then(Value::as_str).unwrap_or_default();
        let id = |k: &str| update.get(k).and_then(Value::as_i64).filter(|&i| i > 0);
        if self.files.contains(&text("file").to_lowercase()) {
            return true;
        }
        let (Some(mod_id), Some(file_id)) = (id("modId"), id("fileId")) else {
            return false;
        };
        self.by_name
            .get(&text("mod").to_lowercase())
            .is_some_and(|m| {
                m.installed_files
                    .iter()
                    .any(|f| f.mod_id == mod_id && f.file_id >= file_id)
            })
    }

    /// Marks updates of an applied change set that are installed by now as done.
    fn settle(&self, rec: &mut striptease_knowledge::ChangeSetRecord) {
        if rec.status != ChangeStatus::Applied {
            return;
        }
        let updates = rec
            .result
            .as_mut()
            .and_then(|r| r.get_mut("updates"))
            .and_then(Value::as_array_mut);
        for u in updates.into_iter().flatten() {
            let left = u.get("needsChoices").or(u.get("skipped"));
            if left.is_some_and(|l| !l.is_null())
                && self.has(u)
                && let Some(o) = u.as_object_mut()
            {
                o.remove("needsChoices");
                o.remove("skipped");
                o.insert("installedSince".into(), json!(true));
            }
        }
    }
}

fn record_json(rec: &striptease_knowledge::ChangeSetRecord) -> napi::Result<Json> {
    serde_json::to_value(rec).map(Json).map_err(err)
}

/// The contents of a change set after validation, ready to store.
struct Checked {
    title: String,
    ops: Value,
    preview: Value,
}

/// Validates and simulates the contents of a change set.
fn check_contents(
    handle: u32,
    title: &str,
    ops: &[Value],
    actor: &str,
    opts: &AnalysisOptions,
) -> napi::Result<Checked> {
    let title = title.trim().to_string();
    if title.is_empty() {
        return Err(err("a change set needs a title"));
    }
    if ops.is_empty() {
        return Err(err("a change set needs at least one operation"));
    }
    let mut parsed = parse_ops(ops)?;
    local_install::pin(&*session(handle)?, &mut parsed)?;
    Ok(Checked {
        title,
        preview: compute_preview(handle, &parsed, actor, opts)?,
        ops: serde_json::to_value(&parsed).map_err(err)?,
    })
}

/// Validates and simulates a change set, stores it as pending and returns it with its
/// preview. Unknown names, impossible moves, rule cycles and LOOT failures are errors
/// (nothing is stored), so the proposer can fix them right away.
#[napi(ts_return_type = "Promise<unknown>")]
pub fn change_set_propose(
    handle: u32,
    actor: String,
    title: String,
    reason: String,
    #[napi(ts_arg_type = "unknown[]")] ops: Vec<Value>,
    masterlist: Option<String>,
    prelude: Option<String>,
) -> AsyncTask<Job<Json>> {
    Job::new(move || {
        let opts = options(masterlist, prelude);
        let new = check_contents(handle, &title, &ops, &actor, &opts)?;
        let s = session(handle)?;
        let mut kb = knowledge(&s)?;
        let id = kb
            .add_change_set(
                now_ms(),
                &actor,
                &s.profile.profile,
                &new.title,
                reason.trim(),
                &new.ops,
                Some(&new.preview),
                ChangeStatus::Pending,
            )
            .map_err(err)?;
        let rec = kb
            .change_set(id)
            .map_err(err)?
            .ok_or_else(|| err("lost the change set"))?;
        record_json(&rec)
    })
}

/// Changes a pending change set in place: what is given replaces the title, the reason or
/// all operations. Checked like a new one; on an error the stored set stays as it is.
#[napi(ts_return_type = "Promise<unknown>")]
pub fn change_set_revise(
    handle: u32,
    id: i64,
    title: Option<String>,
    reason: Option<String>,
    #[napi(ts_arg_type = "unknown[] | undefined | null")] ops: Option<Vec<Value>>,
    masterlist: Option<String>,
    prelude: Option<String>,
) -> AsyncTask<Job<Json>> {
    Job::new(move || {
        let s = session(handle)?;
        let mut kb = knowledge(&s)?;
        let load = |kb: &striptease_knowledge::Knowledge| {
            kb.change_set(id)
                .map_err(err)?
                .ok_or_else(|| err(format!("no change set {id}")))
        };
        let rec = load(&kb)?;
        if rec.status != ChangeStatus::Pending {
            return Err(err(format!(
                "change set {id} is {}, only pending ones can be changed",
                rec.status.as_str()
            )));
        }
        let ops = match ops {
            Some(ops) => ops,
            None => serde_json::from_value(rec.ops.clone()).map_err(err)?,
        };
        let new = check_contents(
            handle,
            title.as_deref().unwrap_or(&rec.title),
            &ops,
            &rec.actor,
            &options(masterlist, prelude),
        )?;
        let reason = reason.as_deref().unwrap_or(&rec.reason).trim();
        let stored = kb
            .revise_change_set(id, rec.revision, &new.title, reason, &new.ops, &new.preview)
            .map_err(err)?;
        let now = load(&kb)?;
        if !stored {
            return Err(err(format!(
                "change set {id} was decided or changed meanwhile (now {}); nothing was changed",
                now.status.as_str()
            )));
        }
        record_json(&now)
    })
}

/// Computes the preview of a stored change set again against the current state.
#[napi(ts_return_type = "Promise<unknown>")]
pub fn change_set_refresh(
    handle: u32,
    id: i64,
    masterlist: Option<String>,
    prelude: Option<String>,
) -> AsyncTask<Job<Json>> {
    Job::new(move || {
        let s = session(handle)?;
        let mut kb = knowledge(&s)?;
        let rec = kb
            .change_set(id)
            .map_err(err)?
            .ok_or_else(|| err(format!("no change set {id}")))?;
        let ops: Vec<Value> = serde_json::from_value(rec.ops.clone()).map_err(err)?;
        let parsed = parse_ops(&ops)?;
        let opts = options(masterlist, prelude);
        match compute_preview(handle, &parsed, &rec.actor, &opts) {
            Ok(p) => {
                kb.set_change_preview(id, rec.revision, &p).map_err(err)?;
            }
            Err(e) => {
                let mut p = rec.preview.clone().unwrap_or_else(|| json!({}));
                p["error"] = json!(e.reason);
                kb.set_change_preview(id, rec.revision, &p).map_err(err)?;
            }
        }
        let rec = kb
            .change_set(id)
            .map_err(err)?
            .ok_or_else(|| err("lost the change set"))?;
        record_json(&rec)
    })
}

#[napi(catch_unwind, ts_return_type = "unknown")]
pub fn change_sets(handle: u32, open_only: bool, limit: u32) -> napi::Result<Json> {
    let s = session(handle)?;
    let kb = knowledge(&s)?;
    let mut sets = kb.change_sets(open_only, limit).map_err(err)?;
    let installed = Installed::new(&s);
    for rec in &mut sets {
        installed.settle(rec);
    }
    serde_json::to_value(sets).map(Json).map_err(err)
}

#[napi(catch_unwind, ts_return_type = "unknown")]
pub fn change_set_get(handle: u32, id: i64) -> napi::Result<Json> {
    let s = session(handle)?;
    let kb = knowledge(&s)?;
    let mut rec = kb
        .change_set(id)
        .map_err(err)?
        .ok_or_else(|| err(format!("no change set {id}")))?;
    Installed::new(&s).settle(&mut rec);
    record_json(&rec)
}

/// Records that an update the apply left for installer choices was installed by hand
/// (its result entry loses `needsChoices` and gets `byHand`). Returns the updated record.
#[napi(catch_unwind, ts_return_type = "unknown")]
pub fn change_set_update_by_hand(handle: u32, id: i64, mod_name: String) -> napi::Result<Json> {
    let s = session(handle)?;
    let mut kb = knowledge(&s)?;
    let rec = kb
        .change_set(id)
        .map_err(err)?
        .ok_or_else(|| err(format!("no change set {id}")))?;
    let mut result = rec.result.clone().unwrap_or_else(|| json!({}));
    let entry = result
        .get_mut("updates")
        .and_then(Value::as_array_mut)
        .and_then(|l| {
            l.iter_mut()
                .find(|u| u.get("mod").and_then(Value::as_str) == Some(mod_name.as_str()))
        })
        .ok_or_else(|| err(format!("change set {id} has no update of {mod_name}")))?;
    if let Some(o) = entry.as_object_mut() {
        o.remove("needsChoices");
        o.insert("byHand".into(), json!(true));
    }
    kb.set_change_result(id, Some(&result)).map_err(err)?;
    let rec = kb
        .change_set(id)
        .map_err(err)?
        .ok_or_else(|| err("lost the change set"))?;
    record_json(&rec)
}

/// Ends an open change set without applying it (`status` says who did not want it); the
/// record stays in the history.
fn close_open(
    handle: u32,
    id: i64,
    status: ChangeStatus,
    by: &str,
    note: Option<&str>,
) -> napi::Result<Json> {
    let s = session(handle)?;
    let mut kb = knowledge(&s)?;
    let rec = kb
        .change_set(id)
        .map_err(err)?
        .ok_or_else(|| err(format!("no change set {id}")))?;
    if !rec.status.is_open() {
        return Err(err(format!("change set {id} is {}", rec.status.as_str())));
    }
    kb.set_change_status(id, status, Some(now_ms()), Some(by), note)
        .map_err(err)?;
    let verb = match status {
        ChangeStatus::Withdrawn => "Withdrew",
        _ => "Rejected",
    };
    kb.record_change(
        by,
        &format!("{verb} change set {id}: {}", rec.title),
        &json!({ "changeSet": id, "status": status.as_str() }),
    )
    .map_err(err)?;
    let rec = kb
        .change_set(id)
        .map_err(err)?
        .ok_or_else(|| err("lost the change set"))?;
    record_json(&rec)
}

/// The user does not want an open change set.
#[napi(catch_unwind, ts_return_type = "unknown")]
pub fn change_set_reject(
    handle: u32,
    id: i64,
    by: String,
    note: Option<String>,
) -> napi::Result<Json> {
    close_open(handle, id, ChangeStatus::Rejected, &by, note.as_deref())
}

/// The proposer takes an open change set back: it stays listed but cannot be applied.
#[napi(catch_unwind, ts_return_type = "unknown")]
pub fn change_set_withdraw(handle: u32, id: i64, by: String, reason: String) -> napi::Result<Json> {
    close_open(handle, id, ChangeStatus::Withdrawn, &by, Some(&reason))
}

// ----- applying ---------------------------------------------------------------------------

fn current_layouts(s: &Session) -> napi::Result<BTreeMap<String, SepRecord>> {
    let layouts = s.shared.layouts_snapshot()?;
    Ok(s.profile
        .mods
        .iter()
        .filter(|m| m.is_separator)
        .map(|m| {
            let l = layouts.get(&m.name).cloned().unwrap_or_default();
            (
                m.name.clone(),
                SepRecord {
                    depth: l.depth,
                    last: l.last,
                    group: l.group,
                },
            )
        })
        .collect())
}

fn take_snapshot(
    s: &Session,
    kind: SnapshotKind,
    name: &str,
    note: &str,
    change_set: Option<i64>,
) -> napi::Result<Snapshot> {
    let rules = RuleSet::load(&s.profile.instance.data_dir()).map_err(err)?;
    store(s)
        .capture(
            &profile_dir(s),
            &s.profile.profile,
            kind,
            name,
            note,
            change_set,
            Some(current_layouts(s)?),
            Some(rules),
        )
        .map_err(err)
}

/// Writes changed separator layouts and updates the shared map.
fn write_layouts(
    s: &Session,
    layouts: &HashMap<String, SepLayout>,
    names: &[String],
) -> napi::Result<()> {
    if names.is_empty() {
        return Ok(());
    }
    check_writable(s)?;
    for n in names {
        if let Some(l) = layouts.get(n) {
            l.write(&s.profile.instance.mod_path(n)).map_err(err)?;
        }
    }
    s.shared.merge_layouts(
        names
            .iter()
            .filter_map(|n| layouts.get(n).map(|l| (n.clone(), l.clone()))),
    )
}

fn same_entries(a: &[ModEntry], b: &[ModEntry]) -> bool {
    a.len() == b.len()
        && a.iter()
            .zip(b)
            .all(|(x, y)| x.name == y.name && x.state == y.state)
}

/// Progress of the `updateMod` and `installFile` operations being installed (polled by the UI).
static UPDATE_RUNNING: AtomicBool = AtomicBool::new(false);
static UPDATE_DONE: AtomicU32 = AtomicU32::new(0);
static UPDATE_TOTAL: AtomicU32 = AtomicU32::new(0);
static UPDATE_CURRENT: Mutex<String> = Mutex::new(String::new());
/// Set by the user's "Cancel": the update installs stop before the next mod and the
/// change set is rolled back to pending.
static UPDATE_CANCEL: AtomicBool = AtomicBool::new(false);
const CANCELLED: &str = "cancelled by the user";

/// Requests (or, with `false`, resets) cancelling the running update installs.
#[napi(catch_unwind)]
pub fn update_apply_cancel(cancel: bool) {
    UPDATE_CANCEL.store(cancel, Ordering::Relaxed);
}

#[napi(
    catch_unwind,
    ts_return_type = "{ running: boolean; done: number; total: number; current: string }"
)]
pub fn update_apply_progress() -> Json {
    Json(json!({
        "running": UPDATE_RUNNING.load(Ordering::Relaxed),
        "done": UPDATE_DONE.load(Ordering::Relaxed),
        "total": UPDATE_TOTAL.load(Ordering::Relaxed),
        "current": UPDATE_CURRENT.lock().map(|c| c.clone()).unwrap_or_default(),
    }))
}

struct UpdateProgress;
impl UpdateProgress {
    fn start(total: usize) -> Self {
        UPDATE_DONE.store(0, Ordering::Relaxed);
        UPDATE_TOTAL.store(total as u32, Ordering::Relaxed);
        UPDATE_RUNNING.store(true, Ordering::Relaxed);
        UpdateProgress
    }
    fn current(&self, name: &str) {
        if let Ok(mut c) = UPDATE_CURRENT.lock() {
            name.clone_into(&mut c);
        }
    }
    fn step(&self) {
        UPDATE_DONE.fetch_add(1, Ordering::Relaxed);
    }
}
impl Drop for UpdateProgress {
    fn drop(&mut self) {
        UPDATE_RUNNING.store(false, Ordering::Relaxed);
        if let Ok(mut c) = UPDATE_CURRENT.lock() {
            c.clear();
        }
    }
}

/// What applying did that the snapshot does not cover, recorded as it happens.
#[derive(Default)]
struct Done {
    updates: Vec<Value>,
    labels: Vec<Value>,
    files: Vec<Value>,
}

impl Done {
    fn is_empty(&self) -> bool {
        self.updates.is_empty() && self.labels.is_empty() && self.files.is_empty()
    }

    fn to_result(&self) -> Value {
        json!({ "updates": self.updates, "labels": self.labels, "files": self.files })
    }

    fn from_result(result: Option<&Value>) -> Self {
        let list = |k: &str| {
            result
                .and_then(|r| r[k].as_array())
                .cloned()
                .unwrap_or_default()
        };
        Done {
            updates: list("updates"),
            labels: list("labels"),
            files: list("files"),
        }
    }

    /// Takes it back, last step first. Returns what was restored and what was left alone.
    fn revert(&self, handle: u32, store: &Store, snap: &Snapshot) -> napi::Result<Reverted> {
        let files_left = files::revert(handle, store, snap, &self.files)?;
        let labels_gone = labels::revert(handle, &self.labels)?;
        Ok(Reverted {
            updates: crate::install::revert_updates(handle, &self.updates)?,
            labels_gone,
            files_left,
        })
    }
}

struct Reverted {
    updates: Vec<String>,
    labels_gone: Vec<String>,
    files_left: Vec<String>,
}

/// Installs the updates and local archives of the change set.
fn install_ops(handle: u32, ops: &[Operation], done: &mut Done) -> napi::Result<()> {
    let count = |part: Part| ops.iter().filter(|o| o.part() == part).count();
    let downloads = if count(Part::Update) > 0 {
        let s = session(handle)?;
        crate::install::download_index(&s.profile.instance.downloads_dir)
    } else {
        HashMap::new()
    };
    let progress = UpdateProgress::start(count(Part::Update) + count(Part::Install));
    for op in ops {
        let (Operation::UpdateMod { mod_name, .. } | Operation::InstallFile { mod_name, .. }) = op
        else {
            continue;
        };
        if UPDATE_CANCEL.load(Ordering::Relaxed) {
            return Err(err(CANCELLED));
        }
        progress.current(mod_name);
        let r = if let Operation::UpdateMod {
            mod_id, file_id, ..
        } = op
        {
            let mut r = match downloads.get(&(*mod_id, *file_id)) {
                Some(file) => {
                    let mut r = crate::install::install_update(handle, mod_name, file)?;
                    r["file"] = json!(file);
                    r
                }
                None => json!({ "skipped": "the file is not in the downloads folder" }),
            };
            r["mod"] = json!(mod_name);
            r["modId"] = json!(mod_id);
            r["fileId"] = json!(file_id);
            r
        } else {
            local_install::apply(handle, op)?
        };
        done.updates.push(r.clone());
        local_install::finish(handle, op, &r)?;
        progress.step();
    }
    Ok(())
}

/// Applies the operations to the session (see the module docs for the order).
fn apply_ops(
    handle: u32,
    ops: &[Operation],
    actor: &str,
    id: i64,
    opts: &AnalysisOptions,
    snap: &Snapshot,
    done: &mut Done,
) -> napi::Result<()> {
    // Installs first: the list operations and a LOOT sort then see the new files.
    install_ops(handle, ops, done)?;
    let new_plugins: Vec<String> = done
        .updates
        .iter()
        .filter_map(|u| u["newPlugins"].as_array())
        .flatten()
        .filter_map(|p| p.as_str().map(str::to_string))
        .collect();
    // Labels and files after the updates: an update rewrites a mod's folder.
    labels::apply(handle, ops, &mut done.labels)?;
    let st = store(&*session(handle)?);
    files::apply(handle, ops, &st, snap, &mut done.files)?;
    let mut mods_changed =
        !done.files.is_empty() || done.updates.iter().any(|u| u.get("files").is_some());
    if ops.iter().any(|o| o.part() == Part::Mods) {
        let first = session(handle)?;
        let shared = first.shared.clone();
        let _guard = shared.serialize_edits()?;
        let s = session(handle)?;
        let sim = sim_mods(&s, ops)?;
        write_layouts(&s, &sim.layouts, &sim.changed_layouts)?;
        if !same_entries(&s.profile.entries(), &sim.entries) || !sim.changed_layouts.is_empty() {
            commit(handle, &s, sim.entries, &[])?;
            mods_changed = true;
        }
    }
    let has_plugin_ops = !new_plugins.is_empty() || ops.iter().any(|o| o.part() == Part::Plugins);
    let mut analysis = None;
    if ops.iter().any(|o| o.part() == Part::Rules) {
        let s = session(handle)?;
        check_writable(&s)?;
        let a = analyze_now(&s, handle, opts, mods_changed)?;
        mods_changed = false;
        let base = plugin_order(&s)?;
        let known: HashSet<String> = base.iter().map(|o| o.entry.name.to_lowercase()).collect();
        let data_dir = s.profile.instance.data_dir();
        let current = RuleSet::load(&data_dir).map_err(err)?;
        let sim = current
            .apply(ops, &known, actor, Some(id), now_ms())
            .map_err(err)?;
        check_groups(&s, &a, opts, &sim.added)?;
        sim.rules.save(&data_dir).map_err(err)?;
        analysis = Some(a);
    }
    if has_plugin_ops {
        let s = session(handle)?;
        let a = match analysis {
            Some(a) if !mods_changed => a,
            _ => analyze_now(&s, handle, opts, mods_changed)?,
        };
        let _guard = s.shared.serialize_edits()?;
        let s = session(handle)?;
        let base = plugin_order(&s)?;
        let userlist = striptease_analysis::userlist_path(&s.profile.instance);
        let start = with_active(&base, &new_plugins.iter().collect::<Vec<_>>());
        let sim = sim_plugins(&s, &a, &start, ops, Some(&userlist), opts)?;
        let changed = plugin_items(&base) != plugin_items(&sim.order);
        if changed {
            write_plugins(&s, &sim.order)?;
        }
    }
    Ok(())
}

/// Which parts of a snapshot to restore.
#[napi(object)]
#[derive(Clone, Copy)]
pub struct RestoreParts {
    pub mods: bool,
    pub plugins: bool,
    pub layout: bool,
    pub inis: bool,
    pub rules: bool,
}

const ALL_PARTS: RestoreParts = RestoreParts {
    mods: true,
    plugins: true,
    layout: true,
    inis: true,
    rules: true,
};

/// Restores a snapshot (or backup) onto the session.
fn restore_snapshot(
    handle: u32,
    snap: &Snapshot,
    snap_store: &Store,
    parts: RestoreParts,
    opts: &AnalysisOptions,
) -> napi::Result<Value> {
    let mut missing_mods = Vec::new();
    let mut missing_plugins = Vec::new();
    let mut mods_changed = false;
    {
        let first = session(handle)?;
        let shared = first.shared.clone();
        let _guard = shared.serialize_edits()?;
        let s = session(handle)?;
        check_writable(&s)?;
        let mut changed_layouts = Vec::new();
        let mut layouts = s.shared.layouts_snapshot()?;
        if parts.layout
            && let Some(saved) = &snap.layouts
        {
            for m in s.profile.mods.iter().filter(|m| m.is_separator) {
                if let Some(r) = saved.get(&m.name) {
                    let want = r.layout();
                    if layouts.get(&m.name).cloned().unwrap_or_default() != want {
                        layouts.insert(m.name.clone(), want);
                        changed_layouts.push(m.name.clone());
                    }
                }
            }
        }
        write_layouts(&s, &layouts, &changed_layouts)?;
        let current = s.profile.entries();
        let mut target = current.clone();
        if parts.mods
            && let Some(saved) = &snap.lists.mods
        {
            let r = lists::restore(&mod_items(&current), saved, Names::Exact);
            missing_mods = r.missing;
            let by_name: HashMap<&str, &ModEntry> =
                current.iter().map(|e| (e.name.as_str(), e)).collect();
            target = r
                .target
                .iter()
                .filter_map(|it| {
                    let e = by_name.get(it.name.as_str())?;
                    let state = match e.state {
                        EntryState::Unmanaged => EntryState::Unmanaged,
                        _ if e.is_separator => e.state,
                        _ if it.active => EntryState::Enabled,
                        _ => EntryState::Disabled,
                    };
                    Some(ModEntry {
                        name: e.name.clone(),
                        state,
                        is_separator: e.is_separator,
                        priority: 0,
                    })
                })
                .collect();
        }
        if !same_entries(&current, &target) || !changed_layouts.is_empty() {
            commit(handle, &s, target, &[])?;
            mods_changed = true;
        }
    }
    let s = session(handle)?;
    if parts.inis {
        let dir = profile_dir(&s);
        for f in snap
            .files
            .iter()
            .filter(|f| f.to_lowercase().ends_with(".ini"))
        {
            let src = snap_store.file(snap, f).map_err(err)?;
            let bytes = fs::read(&src).map_err(err)?;
            striptease_core::fsutil::write_atomic(&dir.join(f), &bytes).map_err(err)?;
        }
    }
    if parts.rules
        && let Some(rules) = &snap.rules
    {
        rules.save(&s.profile.instance.data_dir()).map_err(err)?;
    }
    if parts.plugins
        && let Some(saved) = &snap.lists.plugins
    {
        let a = analyze_now(&s, handle, opts, mods_changed)?;
        let _ = a;
        let _guard = s.shared.serialize_edits()?;
        let s = session(handle)?;
        let base = plugin_order(&s)?;
        let r = lists::restore(&plugin_items(&base), saved, Names::IgnoreCase);
        missing_plugins = r.missing;
        let mut by_name: HashMap<String, OrderItem> = base
            .iter()
            .map(|o| {
                (
                    o.entry.name.to_lowercase(),
                    OrderItem {
                        entry: o.entry.clone(),
                        master: o.master,
                    },
                )
            })
            .collect();
        let order: Vec<OrderItem> = r
            .target
            .iter()
            .filter_map(|it| {
                let mut o = by_name.remove(&it.name.to_lowercase())?;
                if !o.entry.implicit {
                    o.entry.active = it.active;
                }
                Some(o)
            })
            .collect();
        let order = normalize(order);
        if plugin_items(&order) != plugin_items(&base) {
            write_plugins(&s, &order)?;
        }
    }
    Ok(json!({ "missingMods": missing_mods, "missingPlugins": missing_plugins }))
}

/// Applies a pending (or queued) change set: snapshot, write, record. While the instance
/// is read-only the set becomes `queued` instead (the caller retries later). Returns the
/// updated record.
#[napi(ts_return_type = "Promise<unknown>")]
pub fn change_set_apply(
    handle: u32,
    id: i64,
    decided_by: String,
    masterlist: Option<String>,
    prelude: Option<String>,
) -> AsyncTask<Job<Json>> {
    Job::new(move || {
        let s = session(handle)?;
        let mut kb = knowledge(&s)?;
        let rec = kb
            .change_set(id)
            .map_err(err)?
            .ok_or_else(|| err(format!("no change set {id}")))?;
        if !rec.status.is_open() {
            return Err(err(format!("change set {id} is {}", rec.status.as_str())));
        }
        if rec.profile != s.profile.profile {
            return Err(err(format!(
                "change set {id} belongs to profile \"{}\", not \"{}\"",
                rec.profile, s.profile.profile
            )));
        }
        if let Err(e) = check_writable(&s) {
            kb.set_change_status(
                id,
                ChangeStatus::Queued,
                Some(now_ms()),
                Some(&decided_by),
                Some(&e.reason),
            )
            .map_err(err)?;
            let rec = kb
                .change_set(id)
                .map_err(err)?
                .ok_or_else(|| err("lost the change set"))?;
            return record_json(&rec);
        }
        let ops: Vec<Value> = serde_json::from_value(rec.ops.clone()).map_err(err)?;
        let parsed = parse_ops(&ops)?;
        let opts = options(masterlist, prelude);
        let snap = take_snapshot(
            &s,
            SnapshotKind::Auto,
            &format!("Before change set {id}: {}", rec.title),
            &rec.reason,
            Some(id),
        )?;
        kb.set_change_snapshot(id, &snap.id).map_err(err)?;
        let mut done = Done::default();
        let applied = apply_ops(handle, &parsed, &rec.actor, id, &opts, &snap, &mut done);
        if !done.is_empty() {
            kb.set_change_result(id, Some(&done.to_result()))
                .map_err(err)?;
        }
        match applied {
            Ok(()) => {
                kb.set_change_status(
                    id,
                    ChangeStatus::Applied,
                    Some(now_ms()),
                    Some(&decided_by),
                    None,
                )
                .map_err(err)?;
                kb.record_change(
                    &rec.actor,
                    &format!("Change set {id}: {}", rec.title),
                    &json!({
                        "changeSet": id,
                        "approvedBy": decided_by,
                        "reason": rec.reason,
                        "operations": parsed.iter().map(|o| json!({ "summary": o.summary(), "reason": o.reason() })).collect::<Vec<_>>(),
                        "snapshot": snap.id,
                    }),
                )
                .map_err(err)?;
                let keep: HashSet<String> = kb
                    .change_sets(false, 200)
                    .map_err(err)?
                    .into_iter()
                    .filter(|r| r.status == ChangeStatus::Applied)
                    .filter_map(|r| r.snapshot_id)
                    .collect();
                let _ = store(&s).cleanup(&s.profile.profile, &keep);
            }
            Err(e) => {
                // Roll back whatever was written, then the lists.
                let rollback = done
                    .revert(handle, &store(&s), &snap)
                    .and_then(|_| restore_snapshot(handle, &snap, &store(&s), ALL_PARTS, &opts));
                if e.reason == CANCELLED && rollback.is_ok() {
                    // Nothing changed: the set waits for a decision again.
                    kb.set_change_result(id, None).map_err(err)?;
                    kb.set_change_status(id, ChangeStatus::Pending, None, None, None)
                        .map_err(err)?;
                    let rec = kb
                        .change_set(id)
                        .map_err(err)?
                        .ok_or_else(|| err("lost the change set"))?;
                    return record_json(&rec);
                }
                let msg = match rollback {
                    Ok(_) => e.reason.clone(),
                    Err(r) => format!(
                        "{} (restoring the snapshot failed too: {})",
                        e.reason, r.reason
                    ),
                };
                kb.set_change_status(
                    id,
                    ChangeStatus::Failed,
                    Some(now_ms()),
                    Some(&decided_by),
                    Some(&msg),
                )
                .map_err(err)?;
            }
        }
        let rec = kb
            .change_set(id)
            .map_err(err)?
            .ok_or_else(|| err("lost the change set"))?;
        record_json(&rec)
    })
}

/// Undoes an applied change set by restoring its snapshot (an automatic backup of the
/// current state is taken first). Returns the updated record plus what could not be
/// restored.
#[napi(ts_return_type = "Promise<unknown>")]
pub fn change_set_undo(
    handle: u32,
    id: i64,
    by: String,
    masterlist: Option<String>,
    prelude: Option<String>,
) -> AsyncTask<Job<Json>> {
    Job::new(move || {
        let s = session(handle)?;
        let mut kb = knowledge(&s)?;
        let rec = kb
            .change_set(id)
            .map_err(err)?
            .ok_or_else(|| err(format!("no change set {id}")))?;
        if rec.status != ChangeStatus::Applied {
            return Err(err(format!(
                "change set {id} is {}, not applied",
                rec.status.as_str()
            )));
        }
        if rec.profile != s.profile.profile {
            return Err(err(format!(
                "change set {id} belongs to profile \"{}\"",
                rec.profile
            )));
        }
        let snap_id = rec
            .snapshot_id
            .clone()
            .ok_or_else(|| err("the change set has no snapshot"))?;
        check_writable(&s)?;
        let st = store(&s);
        let snap = st.snapshot(&s.profile.profile, &snap_id).map_err(err)?;
        take_snapshot(
            &s,
            SnapshotKind::BeforeRestore,
            &format!("Before undoing change set {id}"),
            "",
            Some(id),
        )?;
        let opts = options(masterlist, prelude);
        let reverted = Done::from_result(rec.result.as_ref()).revert(handle, &st, &snap)?;
        let mut result = restore_snapshot(handle, &snap, &st, ALL_PARTS, &opts)?;
        result["revertedUpdates"] = json!(reverted.updates);
        result["labelsGone"] = json!(reverted.labels_gone);
        result["filesLeft"] = json!(reverted.files_left);
        kb.set_change_status(id, ChangeStatus::Undone, Some(now_ms()), Some(&by), None)
            .map_err(err)?;
        kb.record_change(
            &by,
            &format!("Undid change set {id}: {}", rec.title),
            &json!({ "changeSet": id, "status": "undone", "snapshot": snap_id }),
        )
        .map_err(err)?;
        let rec = kb
            .change_set(id)
            .map_err(err)?
            .ok_or_else(|| err("lost the change set"))?;
        let mut v = serde_json::to_value(rec).map_err(err)?;
        v["restore"] = result;
        Ok(Json(v))
    })
}

// ----- LOOT rules -------------------------------------------------------------------------

/// The LOOT user rules with their reasons, plus the LOOT groups when a masterlist is
/// available (JSON `{ rules, groups, groupsError }`).
#[napi(ts_return_type = "Promise<unknown>")]
pub fn loot_rules(
    handle: u32,
    masterlist: Option<String>,
    prelude: Option<String>,
) -> AsyncTask<Job<Json>> {
    Job::new(move || {
        let s = session(handle)?;
        let rules = RuleSet::load(&s.profile.instance.data_dir()).map_err(err)?;
        let opts = options(masterlist, prelude);
        let variant =
            striptease_game::GameVariant::from_mo2_game_name(&s.profile.instance.game_name)
                .unwrap_or(striptease_game::GameVariant::SkyrimSE);
        let (groups, groups_error) = if opts.masterlist.is_some() {
            match striptease_analysis::loot_groups(&s.profile, variant, &opts) {
                Ok(g) => (serde_json::to_value(g).map_err(err)?, Value::Null),
                Err(e) => (Value::Array(Vec::new()), json!(e)),
            }
        } else {
            (Value::Array(Vec::new()), json!("no masterlist downloaded"))
        };
        Ok(Json(
            json!({ "rules": rules.rules, "groups": groups, "groupsError": groups_error }),
        ))
    })
}

// ----- backups ----------------------------------------------------------------------------

#[napi(catch_unwind, ts_return_type = "unknown")]
pub fn backups_list(handle: u32) -> napi::Result<Json> {
    let s = session(handle)?;
    let list = store(&s)
        .list(&profile_dir(&s), &s.profile.profile)
        .map_err(err)?;
    serde_json::to_value(list).map(Json).map_err(err)
}

/// Saves a named backup of the profile (mod and plugin order, profile INIs, separator
/// layout, LOOT rules). Works while MO2 has the instance open: it only reads its files.
#[napi(catch_unwind, ts_return_type = "unknown")]
pub fn backup_create(handle: u32, name: String, note: String) -> napi::Result<Json> {
    let s = session(handle)?;
    let name = if name.trim().is_empty() {
        "Backup".to_string()
    } else {
        name
    };
    let snap = take_snapshot(&s, SnapshotKind::Backup, &name, &note, None)?;
    serde_json::to_value(json!({ "id": format!("snap:{}", snap.id), "name": snap.name }))
        .map(Json)
        .map_err(err)
}

#[napi(catch_unwind, ts_return_type = "unknown")]
pub fn backup_edit(handle: u32, id: String, name: String, note: String) -> napi::Result<Json> {
    let s = session(handle)?;
    let own = id
        .strip_prefix("snap:")
        .ok_or_else(|| err("only own backups can be edited"))?;
    let snap = store(&s)
        .edit(&s.profile.profile, own, &name, &note)
        .map_err(err)?;
    serde_json::to_value(json!({ "id": id, "name": snap.name, "note": snap.note }))
        .map(Json)
        .map_err(err)
}

/// Moves an own backup into the trash folder.
#[napi(catch_unwind)]
pub fn backup_remove(handle: u32, id: String) -> napi::Result<()> {
    let s = session(handle)?;
    let own = id
        .strip_prefix("snap:")
        .ok_or_else(|| err("only own backups can be removed"))?;
    store(&s).remove(&s.profile.profile, own).map_err(err)
}

/// What restoring a backup would change (JSON): diffs of the mod and plugin lists,
/// entries the backup has that are gone (`missing*`), entries added since (`new*`, they
/// stay), separators whose layout changes, INI files and LOOT rule changes.
#[napi(ts_return_type = "Promise<unknown>")]
pub fn backup_preview(
    handle: u32,
    id: String,
    masterlist: Option<String>,
    prelude: Option<String>,
) -> AsyncTask<Job<Json>> {
    Job::new(move || {
        let s = session(handle)?;
        let st = store(&s);
        let snap = st
            .load(&profile_dir(&s), &s.profile.profile, &id)
            .map_err(err)?;
        let mut out = json!({
            "id": id,
            "name": snap.name,
            "note": snap.note,
            "createdAt": snap.created_at,
            "mods": null, "plugins": null,
            "missingMods": [], "newMods": [], "missingPlugins": [], "newPlugins": [],
            "layoutChanges": [], "inis": [], "rules": null,
        });
        if let Some(saved) = &snap.lists.mods {
            let current = mod_items(&s.profile.entries());
            let r = lists::restore(&current, saved, Names::Exact);
            let mut diff = lists::diff(&current, &r.target, Names::Exact);
            let now = s.shared.layouts_snapshot()?;
            // Restoring also brings back the saved separator layouts.
            let mut restored = now.clone();
            for (name, l) in snap.layouts.iter().flatten() {
                restored.insert(name.clone(), l.layout());
            }
            diff.locate_moves(
                &separator_paths(current.iter().map(|it| it.name.as_str()), &now),
                &separator_paths(r.target.iter().map(|it| it.name.as_str()), &restored),
            );
            out["mods"] = serde_json::to_value(diff).map_err(err)?;
            out["missingMods"] = json!(r.missing);
            out["newMods"] = json!(r.new);
        }
        if let Some(saved) = &snap.lists.plugins {
            let opts = options(masterlist, prelude);
            let current = match analyze_now(&s, handle, &opts, false) {
                Ok(_) => plugin_items(&plugin_order(&s)?),
                Err(_) => {
                    let (p, l) = s.profile.instance.plugin_files(&s.profile.profile);
                    striptease_changes::snapshot::plugins_from_files(p.as_deref(), l.as_deref())
                        .unwrap_or_default()
                }
            };
            let r = lists::restore(&current, saved, Names::IgnoreCase);
            out["plugins"] =
                serde_json::to_value(lists::diff(&current, &r.target, Names::IgnoreCase))
                    .map_err(err)?;
            out["missingPlugins"] = json!(r.missing);
            out["newPlugins"] = json!(r.new);
        }
        if let Some(saved) = &snap.layouts {
            let now = current_layouts(&s)?;
            let changed: Vec<&String> = now
                .iter()
                .filter(|(n, l)| saved.get(*n).is_some_and(|x| x != *l))
                .map(|(n, _)| n)
                .collect();
            out["layoutChanges"] = json!(changed);
        }
        out["inis"] = json!(
            snap.files
                .iter()
                .filter(|f| f.to_lowercase().ends_with(".ini"))
                .collect::<Vec<_>>()
        );
        if let Some(saved) = &snap.rules {
            let now = RuleSet::load(&s.profile.instance.data_dir()).map_err(err)?;
            let key = |r: &LootRule| {
                (
                    r.plugin.to_lowercase(),
                    r.load_after.clone(),
                    r.group.clone(),
                )
            };
            let now_keys: HashSet<_> = now.rules.iter().map(key).collect();
            let saved_keys: HashSet<_> = saved.rules.iter().map(key).collect();
            let back: Vec<&String> = saved
                .rules
                .iter()
                .filter(|r| !now_keys.contains(&key(r)))
                .map(|r| &r.plugin)
                .collect();
            let gone: Vec<&String> = now
                .rules
                .iter()
                .filter(|r| !saved_keys.contains(&key(r)))
                .map(|r| &r.plugin)
                .collect();
            out["rules"] = json!({ "restored": back, "removed": gone });
        }
        Ok(Json(out))
    })
}

/// Restores a backup (any source) after taking an automatic backup of the current state.
#[napi(ts_return_type = "Promise<unknown>")]
pub fn backup_restore(
    handle: u32,
    id: String,
    parts: RestoreParts,
    masterlist: Option<String>,
    prelude: Option<String>,
) -> AsyncTask<Job<Json>> {
    Job::new(move || {
        let s = session(handle)?;
        check_writable(&s)?;
        let st = store(&s);
        let snap = st
            .load(&profile_dir(&s), &s.profile.profile, &id)
            .map_err(err)?;
        let before = take_snapshot(
            &s,
            SnapshotKind::BeforeRestore,
            &format!("Before restoring \"{}\"", snap.name),
            "",
            None,
        )?;
        let opts = options(masterlist, prelude);
        let result = restore_snapshot(handle, &snap, &st, parts, &opts)?;
        let mut kb = knowledge(&s)?;
        kb.record_change(
            "user",
            &format!("Restored backup \"{}\"", snap.name),
            &json!({ "backup": id, "before": before.id }),
        )
        .map_err(err)?;
        let mut v = result;
        v["before"] = json!(format!("snap:{}", before.id));
        Ok(Json(v))
    })
}

/// MO2 Improved snapshots waiting for the one-time import offer (0 once answered).
#[napi(catch_unwind)]
pub fn mo2_improved_snapshots_offer(handle: u32) -> napi::Result<u32> {
    let s = session(handle)?;
    Ok(store(&s)
        .mo2_improved_offer(&profile_dir(&s), &s.profile.profile)
        .map_err(err)? as u32)
}

#[napi(catch_unwind)]
pub fn import_mo2_improved_snapshots(handle: u32, accept: bool) -> napi::Result<u32> {
    let s = session(handle)?;
    Ok(store(&s)
        .import_mo2_improved(&profile_dir(&s), &s.profile.profile, accept)
        .map_err(err)? as u32)
}

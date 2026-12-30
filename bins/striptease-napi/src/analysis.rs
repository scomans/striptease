//! Analysis on top of a session: per-mod state flags, plugin list, SKSE/LOOT reports,
//! knowledge-base notes and tags, overwrite markers and search.
//!
//! Hot paths (row slices, filters) return napi objects; reports and details are JSON
//! (typed on the TypeScript side in `backend-api.ts`).

use std::collections::{BTreeSet, HashMap};
use std::path::PathBuf;
use std::sync::{Arc, LazyLock, Mutex};

use napi::bindgen_prelude::AsyncTask;
use napi_derive::napi;
use serde_json::{Value, json};
use striptease_analysis::striptease_loot::{LootPlugin, Severity};
use striptease_analysis::{AnalysisOptions, ProfileAnalysis};
use striptease_core::{EntryState, version};
use striptease_knowledge::{Annotation, Knowledge};
use striptease_plugins::heatmap::Heatmap;

use crate::{Job, Json, Session, err, session};

/// Per-mod state flags (bit positions are part of the TypeScript contract,
/// see `ModFlag` in `backend-api.ts`).
pub mod flag {
    pub const SKSE_BROKEN: u32 = 1 << 0;
    // 1 << 1 was "breaks on the next update"; the what-if lives on the SKSE page only.
    pub const PLUGIN_PROBLEM: u32 = 1 << 2;
    pub const DIRTY: u32 = 1 << 3;
    pub const LOOT_WARNING: u32 = 1 << 4;
    pub const UPDATE_AVAILABLE: u32 = 1 << 5;
    pub const DISABLED: u32 = 1 << 6;
    pub const UNUSED: u32 = 1 << 7;
    pub const HAS_NOTES: u32 = 1 << 8;
    pub const HAS_TAGS: u32 = 1 << 9;
    pub const HAS_SKSE: u32 = 1 << 10;
    pub const HAS_PLUGINS: u32 = 1 << 11;
    /// Installed with a FOMOD installer (recorded, imported, FOMOD Plus or marked).
    pub const FOMOD: u32 = 1 << 12;
    /// No summary of what the mod is for (separators never count).
    pub const NO_SUMMARY: u32 = 1 << 13;
    /// The summary was written for another version than the installed one.
    pub const SUMMARY_STALE: u32 = 1 << 14;
    /// No category in `meta.ini` (separators never count).
    pub const NO_CATEGORY: u32 = 1 << 15;
    pub const NO_TAGS: u32 = 1 << 16;
    /// The user keeps their own configuration files in it.
    pub const CONFIG_MOD: u32 = 1 << 17;
    /// Some of its files are hidden from the game (`.mohidden`; active mods only).
    pub const HAS_HIDDEN: u32 = 1 << 18;
    pub const COUNT: usize = 19;
}

/// Recomputes the flags of every mod (cheap: one pass over the mods).
pub(crate) fn compute_flags(s: &Session) -> napi::Result<()> {
    let analysis = s.analysis.read().map_err(err)?.clone();
    let notes = s.shared.view()?;
    let flags = s
        .profile
        .mods
        .iter()
        .enumerate()
        .map(|(i, m)| {
            let mut f = 0;
            if m.is_separator {
                return 0;
            }
            if m.meta.update_available() {
                f |= flag::UPDATE_AVAILABLE;
            }
            if m.state == EntryState::Disabled {
                f |= flag::DISABLED;
            }
            if m.origin.is_some() && (m.files == 0 || m.losing == m.files) {
                f |= flag::UNUSED;
            }
            if m.has_hidden {
                f |= flag::HAS_HIDDEN;
            }
            if m.meta.has_notes
                || notes
                    .annotation(&m.name)
                    .is_some_and(|a| !a.notes.is_empty())
            {
                f |= flag::HAS_NOTES;
            }
            if notes
                .annotation(&m.name)
                .is_some_and(|a| !a.tags.is_empty())
            {
                f |= flag::HAS_TAGS;
            }
            if m.meta.categories.is_empty() {
                f |= flag::NO_CATEGORY;
            }
            if notes.annotation(&m.name).is_none_or(|a| a.tags.is_empty()) {
                f |= flag::NO_TAGS;
            }
            match notes.annotation(&m.name) {
                Some(a) if !a.summary.is_empty() => {
                    if version::plain(&a.summary_for_version) != m.meta.shown_version() {
                        f |= flag::SUMMARY_STALE;
                    }
                }
                _ => f |= flag::NO_SUMMARY,
            }
            if notes.annotation(&m.name).is_some_and(|a| a.config_mod) {
                f |= flag::CONFIG_MOD;
            }
            if m.meta.fomod_plus.is_some() || notes.has_fomod(&m.name) {
                f |= flag::FOMOD;
            }
            if let Some(a) = &analysis
                && let Some(x) = finding(s, a, i)
            {
                if let Some(state) = x.skse {
                    f |= flag::HAS_SKSE;
                    if state.is_broken() {
                        f |= flag::SKSE_BROKEN;
                    }
                }
                if !x.plugins.is_empty() {
                    f |= flag::HAS_PLUGINS;
                }
                if x.plugin_problem {
                    f |= flag::PLUGIN_PROBLEM;
                }
                if x.dirty {
                    f |= flag::DIRTY;
                }
                if x.loot >= Some(Severity::Warn) {
                    f |= flag::LOOT_WARNING;
                }
            }
            f
        })
        .collect();
    *s.flags.write().map_err(err)? = flags;
    Ok(())
}

/// Findings of a mod (by current list index). After an edit the analysis may be older
/// than the list; `Session::findings` maps current indices to the analyzed ones.
pub(crate) fn finding<'a>(
    s: &Session,
    a: &'a ProfileAnalysis,
    i: usize,
) -> Option<&'a striptease_analysis::ModFindings> {
    let map = s.findings.read().ok()?;
    let j = (*map.get(i)?)?;
    a.mods.get(j as usize)
}

fn analysis(s: &Session) -> napi::Result<Arc<ProfileAnalysis>> {
    s.analysis
        .read()
        .map_err(err)?
        .clone()
        .ok_or_else(|| err("the profile has not been analyzed yet"))
}

fn severity(s: Severity) -> &'static str {
    match s {
        Severity::Say => "info",
        Severity::Warn => "warning",
        Severity::Error => "error",
    }
}

fn loot_by_name(a: &ProfileAnalysis) -> HashMap<String, &LootPlugin> {
    a.loot
        .as_ref()
        .map(|l| {
            l.plugins
                .iter()
                .map(|p| (p.name.to_lowercase(), p))
                .collect()
        })
        .unwrap_or_default()
}

// ----- running the analysis -----------------------------------------------------------

/// Overview numbers after an analysis (JSON, see `AnalysisSummary` in TypeScript).
fn summary(s: &Session, a: &ProfileAnalysis) -> napi::Result<Value> {
    let flags = s.flags.read().map_err(err)?;
    let mut counts = vec![0u32; flag::COUNT];
    for f in flags.iter() {
        for (bit, c) in counts.iter_mut().enumerate() {
            if f & (1 << bit) != 0 {
                *c += 1;
            }
        }
    }
    let loot = match &a.loot {
        Ok(l) => json!({
            "ok": true,
            "masterlist": l.masterlist,
            "general": l.general.len(),
            "pluginsWithEntries": l.plugins.len(),
            "dirty": l.plugins.iter().filter(|p| !p.dirty.is_empty()).count(),
            "warnings": l.plugins.iter().filter(|p| p.worst() == Some(Severity::Warn)).count(),
            "errors": l.plugins.iter().filter(|p| p.worst() == Some(Severity::Error)).count(),
        }),
        Err(e) => json!({ "ok": false, "error": e }),
    };
    let r = &a.skse;
    Ok(json!({
        "flagCounts": counts,
        "timings": a.timings,
        "plugins": {
            "total": a.plugins.plugins.len(),
            "stats": a.plugins.stats,
            "withProblems": a.plugins.plugins.iter().filter(|p| p.has_problem()).count(),
            "eslEligible": a.plugins.plugins.iter().filter(|p| p.active && !p.is_light && p.esl_eligible).count(),
        },
        "skse": {
            "vr": r.vr,
            "gameRuntime": r.game_runtime,
            "skseRuntimes": r.skse_runtimes,
            "skseMatchesGame": r.skse_matches_game,
            "addressLibraryFile": r.address_library_file,
            "addressLibraryPresent": r.address_library_present,
            "counts": r.counts,
            "brokenMods": r.broken_mods.len(),
            "notes": r.notes,
            // Read on every call: Steam changes the manifest while the app runs.
            "updatePending": striptease_game::steam::update_pending(
                &s.profile.instance.game_path,
                a.variant.steam_app_id(),
            ),
        },
        "loot": loot,
        "whiteouts": a.whiteouts.len(),
    }))
}

/// Runs (or, unless `force`, reuses) the full analysis of a session: plugins, SKSE,
/// LOOT (needs the masterlist files) and overwrite markers.
#[napi(ts_return_type = "Promise<unknown>")]
pub fn analyze_session(
    handle: u32,
    masterlist: Option<String>,
    prelude: Option<String>,
    language: Option<String>,
    force: Option<bool>,
) -> AsyncTask<Job<Json>> {
    Job::new(move || {
        let s = session(handle)?;
        let opts = AnalysisOptions {
            masterlist: masterlist.map(PathBuf::from),
            prelude: prelude.map(PathBuf::from),
            language: language.unwrap_or_else(|| "en".into()),
        };
        let a = analyze_now(&s, handle, &opts, force.unwrap_or(false))?;
        summary(&s, &a).map(Json)
    })
}

/// Runs (or, unless `force`, reuses) the analysis of the session snapshot `s` and stores
/// it when `s` is still the current snapshot of `handle`.
pub(crate) fn analyze_now(
    s: &Arc<Session>,
    handle: u32,
    opts: &AnalysisOptions,
    force: bool,
) -> napi::Result<Arc<striptease_analysis::ProfileAnalysis>> {
    let _running = s.shared.serialize_analysis()?;
    let existing = s.analysis.read().map_err(err)?.clone();
    Ok(match existing {
        Some(a) if !force => a,
        _ => {
            let a = Arc::new(striptease_analysis::analyze(&s.profile, opts));
            // The list may have been edited meanwhile: the result then belongs to an
            // older snapshot and is only returned, not stored.
            let current = session(handle)?;
            if current.generation == s.generation {
                *s.findings.write().map_err(err)? =
                    (0..s.profile.mods.len() as u32).map(Some).collect();
                *s.analysis.write().map_err(err)? = Some(a.clone());
                apply_plugin_filter(s, &a)?;
                compute_flags(s)?;
                let (text, flags) = s.filter.read().map_err(err)?.clone();
                apply_mod_filter(s, &text, flags)?;
            }
            a
        }
    })
}

/// Number of mods per flag bit (index = bit position).
#[napi(catch_unwind)]
pub fn mod_flag_counts(handle: u32) -> napi::Result<Vec<u32>> {
    let s = session(handle)?;
    let flags = s.flags.read().map_err(err)?;
    let mut counts = vec![0u32; flag::COUNT];
    for f in flags.iter() {
        for (bit, c) in counts.iter_mut().enumerate() {
            if f & (1 << bit) != 0 {
                *c += 1;
            }
        }
    }
    Ok(counts)
}

// ----- mod filter ----------------------------------------------------------------------

/// Applies text and flag filters to the mod list. Text matches the name, tags, notes
/// and plugin names (case-insensitive); with `flags` set only mods having at least one
/// of the flags remain (separators are hidden then). Returns the number of visible rows.
pub(crate) fn apply_mod_filter(s: &Session, text: &str, flags: u32) -> napi::Result<u32> {
    let mut visible = filter_mods_ui(s, text, flags)?;
    let (key, desc) = s.mod_sort.read().map_err(err)?.clone();
    sort_mods(s, &mut visible, &key, desc)?;
    let n = visible.len() as u32;
    *s.visible.write().map_err(err)? = visible;
    *s.filter.write().map_err(err)? = (text.to_string(), flags);
    Ok(n)
}

/// Like [`filter_mods`], plus what only the UI list does: without a filter, collapsed
/// separators hide their blocks; in focus mode only the focus set remains.
fn filter_mods_ui(s: &Session, text: &str, flags: u32) -> napi::Result<Vec<u32>> {
    let focus = s.shared.focus()?;
    let category = s.shared.category_filter()?;
    let sorted = {
        let key = &s.mod_sort.read().map_err(err)?.0;
        !key.is_empty() && key != "priority"
    };
    if text.trim().is_empty() && flags == 0 && focus.is_none() && !sorted && category.is_none() {
        let view = s.shared.view()?;
        let n = s.profile.mods.len();
        let mut out = Vec::with_capacity(n);
        let mut i = 0;
        while i < n {
            out.push(i as u32);
            let m = &s.profile.mods[i];
            if m.is_separator && view.is_collapsed(&m.name) {
                i = s.outline.block_end[i] as usize;
            } else {
                i += 1;
            }
        }
        return Ok(out);
    }
    let mut v = filter_mods(s, text, flags)?;
    if let Some(c) = category {
        v.retain(|&i| {
            let m = &s.profile.mods[i as usize];
            !m.is_separator
                && if c == 0 {
                    m.meta.categories.is_empty()
                } else {
                    m.meta.categories.contains(&c)
                }
        });
    }
    if let Some(f) = focus {
        v.retain(|&i| f.members.contains(&s.profile.mods[i as usize].name));
    }
    Ok(v)
}

/// Full-list indices of the mods matching a text and flag filter.
pub(crate) fn filter_mods(s: &Session, text: &str, flags: u32) -> napi::Result<Vec<u32>> {
    let needle = text.trim().to_lowercase();
    let mod_flags = s.flags.read().map_err(err)?;
    let notes = s.shared.view()?;
    let analysis = s.analysis.read().map_err(err)?.clone();
    let matches_text = |i: usize| -> bool {
        if needle.is_empty() {
            return true;
        }
        let m = &s.profile.mods[i];
        if m.name.to_lowercase().contains(&needle) {
            return true;
        }
        if let Some(a) = notes.annotation(&m.name)
            && (a.notes.to_lowercase().contains(&needle)
                || a.summary.to_lowercase().contains(&needle)
                || a.tags.iter().any(|t| t.to_lowercase().contains(&needle)))
        {
            return true;
        }
        if let Some(a) = &analysis
            && let Some(x) = finding(s, a, i)
        {
            return x.plugins.iter().any(|&p| {
                a.plugins.plugins[p as usize]
                    .name
                    .to_lowercase()
                    .contains(&needle)
            });
        }
        false
    };
    let visible: Vec<u32> = (0..s.profile.mods.len())
        .filter(|&i| flags == 0 || mod_flags.get(i).is_some_and(|f| f & flags != 0))
        .filter(|&i| matches_text(i))
        .map(|i| i as u32)
        .collect();
    Ok(visible)
}

/// How bad a mod's state flags are (higher = worse), for sorting by state.
fn mod_severity(f: u32) -> u32 {
    [
        (flag::SKSE_BROKEN, 16),
        (flag::PLUGIN_PROBLEM, 8),
        (flag::DIRTY, 4),
        (flag::LOOT_WARNING, 2),
        (flag::HAS_NOTES, 1),
    ]
    .iter()
    .filter(|(bit, _)| f & bit != 0)
    .map(|(_, w)| w)
    .sum()
}

/// Sorts full-list mod indices in place (see [`crate::set_mod_sort`]). Ties keep the
/// priority order; "worst first" columns (state, conflicts) put problems first ascending.
fn sort_mods(s: &Session, visible: &mut Vec<u32>, key: &str, desc: bool) -> napi::Result<()> {
    let mods = &s.profile.mods;
    if key.is_empty() || key == "priority" {
        if desc {
            visible.reverse();
        }
        return Ok(());
    }
    visible.retain(|&i| !mods[i as usize].is_separator);
    let flags = s.flags.read().map_err(err)?;
    let notes = s.shared.view()?;
    let lower = |t: &str| t.to_lowercase();
    // Precomputed keys: string keys sort with empty values last.
    enum K {
        Num(i64),
        Text(bool, String),
    }
    let mut keyed: Vec<(K, u32)> = visible
        .iter()
        .map(|&i| {
            let m = &mods[i as usize];
            let k = match key {
                "name" => K::Text(false, lower(&m.name)),
                "conflicts" => K::Num(-(i64::from(m.losing) * 1_000_000 + i64::from(m.winning))),
                "state" => K::Num(-i64::from(mod_severity(
                    flags.get(i as usize).copied().unwrap_or(0),
                ))),
                "category" => {
                    let tags = notes
                        .annotation(&m.name)
                        .map(|a| a.tags.join(" "))
                        .unwrap_or_default();
                    let cat = m
                        .meta
                        .primary_category
                        .and_then(|c| s.categories.get(&c).cloned())
                        .unwrap_or_default();
                    let t = lower(format!("{tags} {cat}").trim());
                    K::Text(t.is_empty(), t)
                }
                "version" => K::Text(m.meta.version.is_empty(), lower(m.meta.shown_version())),
                "nexus" => K::Num(m.meta.mod_id.unwrap_or(i64::MAX)),
                _ => K::Num(0),
            };
            (k, i)
        })
        .collect();
    keyed.sort_by(|(a, ia), (b, ib)| {
        let primary = match (a, b) {
            (K::Num(x), K::Num(y)) => x.cmp(y),
            (K::Text(ea, x), K::Text(eb, y)) => ea.cmp(eb).then_with(|| x.cmp(y)),
            _ => std::cmp::Ordering::Equal,
        };
        (if desc { primary.reverse() } else { primary }).then(ia.cmp(ib))
    });
    *visible = keyed.into_iter().map(|(_, i)| i).collect();
    Ok(())
}

// ----- notes and tags ------------------------------------------------------------------

fn mod_name(s: &Session, index: u32) -> napi::Result<String> {
    s.profile
        .mods
        .get(index as usize)
        .map(|m| m.name.clone())
        .ok_or_else(|| err("index out of range"))
}

pub(crate) fn update_annotation(
    s: &Session,
    index: u32,
    change: impl FnOnce(&mut Knowledge, &str) -> striptease_knowledge::Result<()>,
) -> napi::Result<()> {
    annotate(s, &mod_name(s, index)?, change)?;
    refresh_flags(s).map(|_| ())
}

/// Changes the knowledge base record of a mod and what the session shows of it. The flags of
/// the mod list are up to the caller.
pub(crate) fn annotate(
    s: &Session,
    name: &str,
    change: impl FnOnce(&mut Knowledge, &str) -> striptease_knowledge::Result<()>,
) -> napi::Result<()> {
    let mut kb = Knowledge::open(&s.profile.instance.data_dir()).map_err(err)?;
    change(&mut kb, name).map_err(err)?;
    let record = kb.mod_record(name).map_err(err)?;
    let summary = record.summary.unwrap_or_default();
    let annotation = (!record.notes.is_empty()
        || !record.tags.is_empty()
        || !summary.text.is_empty()
        || record.config_mod)
        .then(|| Annotation {
            name: name.to_string(),
            notes: record.notes,
            tags: record.tags,
            summary: summary.text,
            summary_for_version: summary.for_version,
            config_mod: record.config_mod,
        });
    s.shared.set_annotation(name, annotation)
}

/// Recomputes the mod flags and applies the filter again. Returns the number of visible rows.
pub(crate) fn refresh_flags(s: &Session) -> napi::Result<u32> {
    compute_flags(s)?;
    let (text, flags) = s.filter.read().map_err(err)?.clone();
    apply_mod_filter(s, &text, flags)
}

/// Marks mods as config mods (or removes the mark): the user keeps their own configuration
/// files there, so edits of the AI go there too. Returns the number of visible rows.
#[napi(catch_unwind)]
pub fn set_config_mods(handle: u32, indices: Vec<u32>, on: bool) -> napi::Result<u32> {
    let s = session(handle)?;
    for i in indices {
        let m = s.profile.mods.get(i as usize);
        if let Some(m) = m.filter(|m| !m.is_separator && m.state != EntryState::Unmanaged) {
            annotate(&s, &m.name, |kb, name| kb.set_config_mod(name, on))?;
        }
    }
    refresh_flags(&s)
}

/// Stores the notes of a mod in the knowledge base (`.striptease/`, never in MO2 files).
#[napi(catch_unwind)]
pub fn set_mod_notes(handle: u32, index: u32, notes: String) -> napi::Result<()> {
    let s = session(handle)?;
    update_annotation(&s, index, |kb, name| kb.set_notes(name, &notes))
}

/// Sets (or, with empty text, clears) the summary of a mod: what it is for. `by` is
/// `user` or `ai`; the AI never replaces a text the user wrote (returns `false` then).
/// The summary is tied to the mod version installed now, so a later update marks it stale.
#[napi(catch_unwind)]
pub fn set_mod_summary(handle: u32, index: u32, text: String, by: String) -> napi::Result<bool> {
    let s = session(handle)?;
    let version = s
        .profile
        .mods
        .get(index as usize)
        .map(|m| m.meta.shown_version().to_string())
        .ok_or_else(|| err("index out of range"))?;
    let mut written = false;
    update_annotation(&s, index, |kb, name| {
        written = kb.set_summary(name, &text, &by, &version)?;
        Ok(())
    })?;
    Ok(written)
}

/// Replaces the tags of a mod (trimmed, deduplicated, empty ones dropped).
#[napi(catch_unwind)]
pub fn set_mod_tags(handle: u32, index: u32, tags: Vec<String>) -> napi::Result<()> {
    let s = session(handle)?;
    let tags: Vec<String> = tags
        .iter()
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    update_annotation(&s, index, |kb, name| kb.set_tags(name, &tags))
}

/// Every tag in use with its number of mods, most used first.
#[napi(object)]
pub struct TagCount {
    pub tag: String,
    pub mods: u32,
}

#[napi(catch_unwind)]
pub fn all_tags(handle: u32) -> napi::Result<Vec<TagCount>> {
    let s = session(handle)?;
    let notes = s.shared.view()?;
    let mut counts: HashMap<&str, u32> = HashMap::new();
    for a in notes.annotations() {
        for t in &a.tags {
            *counts.entry(t).or_default() += 1;
        }
    }
    let mut out: Vec<TagCount> = counts
        .into_iter()
        .map(|(tag, mods)| TagCount {
            tag: tag.to_string(),
            mods,
        })
        .collect();
    out.sort_by(|a, b| b.mods.cmp(&a.mods).then_with(|| a.tag.cmp(&b.tag)));
    Ok(out)
}

// ----- mod details ---------------------------------------------------------------------

/// Everything known about one mod (JSON, see `ModDetails` in TypeScript).
#[napi(catch_unwind, ts_return_type = "unknown")]
pub fn mod_details(handle: u32, index: u32) -> napi::Result<Json> {
    let s = session(handle)?;
    let i = index as usize;
    let m = s
        .profile
        .mods
        .get(i)
        .ok_or_else(|| err("index out of range"))?;
    let notes = s.shared.view()?;
    let annotation = notes.annotation(&m.name);
    let flags = s.flags.read().map_err(err)?.get(i).copied().unwrap_or(0);
    let analysis = s.analysis.read().map_err(err)?.clone();
    // Who wrote the summary (user or ai) lives only in the record, not in the shared view.
    let summary = Knowledge::open(&s.profile.instance.data_dir())
        .and_then(|kb| kb.mod_record(&m.name))
        .map_err(err)?
        .summary
        .map(|mut x| {
            // Older summaries were stored with MO2's scheme letter.
            x.for_version = version::plain(&x.for_version).to_string();
            x
        });

    let conflicts = crate::mod_conflicts(handle, index)?;
    let peers = |v: &[crate::ConflictPeer]| {
        v.iter()
            .map(|p| json!({ "name": p.name, "files": p.files }))
            .collect::<Vec<_>>()
    };

    let mut findings = Value::Null;
    if let Some(a) = &analysis
        && let Some(x) = finding(&s, a, i)
    {
        let loot = loot_by_name(a);
        let plugins: Vec<Value> = x
            .plugins
            .iter()
            .map(|&p| {
                let info = &a.plugins.plugins[p as usize];
                let lp = loot.get(&info.name.to_lowercase());
                json!({
                    "index": info.index,
                    "name": info.name,
                    "active": info.active,
                    "light": info.is_light,
                    "master": info.is_master,
                    "missingMasters": info.missing_masters,
                    "lateMasters": info.late_masters,
                    "conflicts": info.conflicts,
                    "error": info.error,
                    "loot": lp,
                })
            })
            .collect();
        let dlls: Vec<&_> = a
            .skse
            .dlls
            .iter()
            .filter(|d| d.mod_name == m.name)
            .collect();

        // Dependencies through plugin masters: which mods provide the masters of this
        // mod's plugins, and which mods have plugins that need this mod's plugins.
        let origin_of: HashMap<String, &str> = a
            .plugins
            .plugins
            .iter()
            .filter_map(|p| Some((p.name.to_lowercase(), p.origin.as_deref()?)))
            .collect();
        let own: BTreeSet<String> = x
            .plugins
            .iter()
            .map(|&p| a.plugins.plugins[p as usize].name.to_lowercase())
            .collect();
        let mut requires = BTreeSet::new();
        for &p in &x.plugins {
            for master in &a.plugins.plugins[p as usize].masters {
                match origin_of.get(&master.to_lowercase()) {
                    Some(&o) if o != m.name => {
                        requires.insert(o.to_string());
                    }
                    _ => {}
                }
            }
        }
        let mut required_by = BTreeSet::new();
        for p in &a.plugins.plugins {
            let Some(o) = p.origin.as_deref() else {
                continue;
            };
            if o != m.name && p.masters.iter().any(|ms| own.contains(&ms.to_lowercase())) {
                required_by.insert(o.to_string());
            }
        }
        findings = json!({
            "skse": x.skse,
            "plugins": plugins,
            "dlls": dlls,
            "requires": requires,
            "requiredBy": required_by,
        });
    }

    Ok(Json(json!({
        "index": index,
        "name": m.name,
        "priority": m.priority,
        "state": format!("{:?}", m.state),
        "separator": m.is_separator,
        "flags": flags,
        "files": m.files,
        "winning": m.winning,
        "losing": m.losing,
        "meta": {
            "version": m.meta.shown_version(),
            "newestVersion": m.meta.shown_newest_version(),
            "nexusId": m.meta.mod_id,
            "url": m.meta.url,
            "installationFile": m.meta.installation_file,
            "repository": m.meta.repository,
            "hasMo2Notes": m.meta.has_notes,
            "mo2Notes": if m.meta.has_notes { mo2_notes(&s.profile.instance.mod_path(&m.name)) } else { String::new() },
            "endorsed": m.meta.endorsed,
            "tracked": m.meta.tracked,
            "categories": m.meta.categories,
        },
        "path": s.profile.instance.mod_path(&m.name).to_string_lossy(),
        "notes": annotation.map(|a| a.notes.as_str()).unwrap_or(""),
        "tags": annotation.map(|a| a.tags.clone()).unwrap_or_default(),
        "summary": summary,
        "overwrites": peers(&conflicts.overwrites),
        "overwrittenBy": peers(&conflicts.overwritten_by),
        "findings": findings,
    })))
}

/// MO2's own notes and comments of a mod (`meta.ini`), as plain text. MO2 stores notes
/// as rich text (HTML); tags are dropped and line breaks kept.
fn mo2_notes(mod_dir: &std::path::Path) -> String {
    let Ok(bytes) = std::fs::read(mod_dir.join("meta.ini")) else {
        return String::new();
    };
    let ini = striptease_core::qtini::QtIni::parse(&String::from_utf8_lossy(&bytes));
    let mut out = Vec::new();
    for key in ["comments", "notes"] {
        let Some(v) = ini
            .get("General", key)
            .map(str::trim)
            .filter(|v| !v.is_empty())
        else {
            continue;
        };
        out.push(if v.contains('<') {
            html_text(v)
        } else {
            v.to_string()
        });
    }
    out.join("\n\n")
}

/// Text of a small HTML fragment: tags removed, block ends as line breaks, the common
/// entities decoded. The `<head>`/`<style>` part of Qt's rich text is skipped.
fn html_text(html: &str) -> String {
    let body = html
        .find("<body")
        .and_then(|i| html[i..].find('>').map(|j| &html[i + j + 1..]))
        .unwrap_or(html);
    let mut out = String::new();
    let mut tag = String::new();
    let mut in_tag = false;
    for c in body.chars() {
        match c {
            '<' => {
                in_tag = true;
                tag.clear();
            }
            '>' if in_tag => {
                in_tag = false;
                let t = tag.trim_start_matches('/').to_ascii_lowercase();
                if t.starts_with("br")
                    || (tag.starts_with('/')
                        && (t.starts_with('p') || t.starts_with("div") || t.starts_with("li")))
                {
                    out.push('\n');
                }
            }
            _ if in_tag => tag.push(c),
            _ => out.push(c),
        }
    }
    out.replace("&nbsp;", " ")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&amp;", "&")
        .trim()
        .to_string()
}

// ----- plugin list ---------------------------------------------------------------------

#[napi(object)]
pub struct PluginRow {
    /// Position in the load order (index into the full list).
    pub index: u32,
    pub name: String,
    pub active: bool,
    pub implicit: bool,
    pub light: bool,
    pub master: bool,
    /// Providing mod (`None` = the game's `Data` folder).
    pub origin: Option<String>,
    pub records: u32,
    pub overrides: u32,
    pub new_records: u32,
    pub conflicts: u32,
    pub wins: u32,
    pub loses: u32,
    pub missing_masters: u32,
    pub late_masters: u32,
    pub esl_eligible: bool,
    /// ESL-flagged with own records outside the light range.
    pub esl_out_of_range: bool,
    /// Overrides of records a master does not define (patch older than a compacted master).
    pub stale_master_refs: u32,
    pub problem: bool,
    pub error: Option<String>,
    /// Worst LOOT entry: `info`, `warning` or `error`.
    pub loot: Option<String>,
    pub dirty: bool,
}

/// Rows `start..start+count` of the filtered plugin list.
#[napi(catch_unwind)]
pub fn plugin_rows(handle: u32, start: u32, count: u32) -> napi::Result<Vec<PluginRow>> {
    let s = session(handle)?;
    let a = analysis(&s)?;
    let visible = s.plugin_visible.read().map_err(err)?;
    let start = (start as usize).min(visible.len());
    let end = (start + count as usize).min(visible.len());
    Ok(make_plugin_rows(&a, &visible[start..end]))
}

fn make_plugin_rows(a: &ProfileAnalysis, indices: &[u32]) -> Vec<PluginRow> {
    let loot = loot_by_name(a);
    indices
        .iter()
        .map(|&i| {
            let p = &a.plugins.plugins[i as usize];
            let lp = loot.get(&p.name.to_lowercase()).filter(|_| p.active);
            PluginRow {
                index: p.index,
                name: p.name.clone(),
                active: p.active,
                implicit: p.implicit,
                light: p.is_light,
                master: p.is_master,
                origin: p.origin.clone(),
                records: p.records,
                overrides: p.overrides,
                new_records: p.new_records,
                conflicts: p.conflicts,
                wins: p.wins,
                loses: p.loses,
                missing_masters: p.missing_masters.len() as u32,
                late_masters: p.late_masters.len() as u32,
                esl_eligible: !p.is_light && p.esl_eligible,
                esl_out_of_range: p.esl_out_of_range,
                stale_master_refs: p.stale_master_refs.iter().map(|x| x.records).sum(),
                problem: p.has_problem(),
                error: p.error.clone(),
                loot: lp.and_then(|l| l.worst()).map(|w| severity(w).to_string()),
                dirty: lp.is_some_and(|l| !l.dirty.is_empty()),
            }
        })
        .collect()
}

/// Load-order indices of the plugins matching a filter (see [`set_plugin_filter`]).
fn filter_plugins(a: &ProfileAnalysis, text: &str, mode: &str) -> Vec<u32> {
    let loot = loot_by_name(a);
    let needle = text.trim().to_lowercase();
    a.plugins
        .plugins
        .iter()
        .filter(|p| match mode {
            "active" => p.active,
            "problems" => p.has_problem(),
            "loot" => {
                p.active
                    && loot
                        .get(&p.name.to_lowercase())
                        .is_some_and(|l| l.worst() >= Some(Severity::Warn))
            }
            "conflicts" => p.loses > 0,
            "eslEligible" => p.active && !p.is_light && p.esl_eligible,
            _ => true,
        })
        .filter(|p| {
            needle.is_empty()
                || p.name.to_lowercase().contains(&needle)
                || p.origin
                    .as_deref()
                    .is_some_and(|o| o.to_lowercase().contains(&needle))
        })
        .map(|p| p.index)
        .collect()
}

/// Filters the plugin list. `mode`: `all`, `active`, `problems` (missing/late masters,
/// read errors), `loot` (LOOT warnings/errors or dirty), `conflicts` (loses records),
/// `eslEligible`. Returns the number of visible rows.
#[napi(catch_unwind)]
pub fn set_plugin_filter(handle: u32, text: String, mode: Option<String>) -> napi::Result<u32> {
    let s = session(handle)?;
    let a = analysis(&s)?;
    *s.plugin_filter.write().map_err(err)? = (text, mode.unwrap_or_default());
    apply_plugin_filter(&s, &a)
}

/// Sorts the filtered plugin list by a column: `index` (load order, default), `name`,
/// `type`, `records`, `conflicts`, `state`, `mod`; `desc` reverses it. Returns the number
/// of visible rows.
#[napi(catch_unwind)]
pub fn set_plugin_sort(handle: u32, key: String, desc: Option<bool>) -> napi::Result<u32> {
    let s = session(handle)?;
    let a = analysis(&s)?;
    *s.plugin_sort.write().map_err(err)? = (key, desc.unwrap_or(false));
    apply_plugin_filter(&s, &a)
}

/// Position of a plugin (by name, case-insensitive) in the filtered plugin list, or
/// `null` when the filter hides it.
#[napi(catch_unwind)]
pub fn plugin_visible_position(handle: u32, name: String) -> napi::Result<Option<u32>> {
    let s = session(handle)?;
    let a = analysis(&s)?;
    let visible = s.plugin_visible.read().map_err(err)?;
    Ok(visible
        .iter()
        .position(|&i| {
            a.plugins.plugins[i as usize]
                .name
                .eq_ignore_ascii_case(&name)
        })
        .map(|p| p as u32))
}

/// Re-applies the session's plugin filter and sort.
fn apply_plugin_filter(s: &Session, a: &ProfileAnalysis) -> napi::Result<u32> {
    let (text, mode) = s.plugin_filter.read().map_err(err)?.clone();
    let (key, desc) = s.plugin_sort.read().map_err(err)?.clone();
    let mut visible = filter_plugins(a, &text, &mode);
    sort_plugins(a, &mut visible, &key, desc);
    let n = visible.len() as u32;
    *s.plugin_visible.write().map_err(err)? = visible;
    Ok(n)
}

/// Sorts load-order indices in place; ties keep the load order.
fn sort_plugins(a: &ProfileAnalysis, visible: &mut [u32], key: &str, desc: bool) {
    if key.is_empty() || key == "index" {
        if desc {
            visible.reverse();
        }
        return;
    }
    let plugins = &a.plugins.plugins;
    let loot = loot_by_name(a);
    let severity = |p: &striptease_analysis::striptease_plugins::PluginInfo| -> i64 {
        let lp = loot.get(&p.name.to_lowercase()).filter(|_| p.active);
        let mut v = 0;
        if p.has_problem() {
            v += 16;
        }
        match lp.and_then(|l| l.worst()) {
            Some(Severity::Error) => v += 8,
            Some(Severity::Warn) => v += 4,
            _ => {}
        }
        if lp.is_some_and(|l| !l.dirty.is_empty()) {
            v += 2;
        }
        if !p.is_light && p.esl_eligible {
            v += 1;
        }
        v
    };
    let mut keyed: Vec<(i64, String, u32)> = visible
        .iter()
        .map(|&i| {
            let p = &plugins[i as usize];
            let (n, t) = match key {
                "name" => (0, p.name.to_lowercase()),
                "type" => (
                    -(i64::from(p.is_master) * 2 + i64::from(p.is_light)),
                    String::new(),
                ),
                "records" => (i64::from(p.records), String::new()),
                "conflicts" => (
                    -(i64::from(p.loses) * 1_000_000 + i64::from(p.wins)),
                    String::new(),
                ),
                "state" => (-severity(p), String::new()),
                "mod" => (
                    i64::from(p.origin.is_none()),
                    p.origin.as_deref().unwrap_or("").to_lowercase(),
                ),
                _ => (0, String::new()),
            };
            (n, t, i)
        })
        .collect();
    keyed.sort_by(|(na, ta, ia), (nb, tb, ib)| {
        let primary = na.cmp(nb).then_with(|| ta.cmp(tb));
        (if desc { primary.reverse() } else { primary }).then(ia.cmp(ib))
    });
    for (slot, (_, _, i)) in visible.iter_mut().zip(keyed) {
        *slot = i;
    }
}

#[napi(object)]
pub struct PluginPage {
    pub total: u32,
    pub rows: Vec<PluginRow>,
}

/// Like [`set_plugin_filter`] + [`plugin_rows`] without changing the session's filter.
#[napi(catch_unwind)]
pub fn query_plugins(
    handle: u32,
    text: String,
    mode: String,
    offset: u32,
    limit: u32,
) -> napi::Result<PluginPage> {
    let s = session(handle)?;
    let a = analysis(&s)?;
    let matching = filter_plugins(&a, &text, &mode);
    let start = (offset as usize).min(matching.len());
    let end = (start + limit as usize).min(matching.len());
    Ok(PluginPage {
        total: matching.len() as u32,
        rows: make_plugin_rows(&a, &matching[start..end]),
    })
}

/// One plugin with its record conflicts and LOOT entry (JSON, see `PluginDetails`).
#[napi(catch_unwind, ts_return_type = "unknown")]
pub fn plugin_details(handle: u32, index: u32) -> napi::Result<Json> {
    let s = session(handle)?;
    let a = analysis(&s)?;
    let i = index as usize;
    let info = a
        .plugins
        .plugins
        .get(i)
        .ok_or_else(|| err("index out of range"))?;
    let pairs = |v: &[striptease_analysis::striptease_plugins::PluginPair]| {
        v.iter()
            .map(|p| {
                json!({
                    "plugin": a.plugins.plugins[p.other as usize].name,
                    "records": p.records,
                })
            })
            .collect::<Vec<_>>()
    };
    let loot = loot_by_name(&a);
    let dependents: Vec<&str> = a
        .plugins
        .plugins
        .iter()
        .filter(|p| p.masters.iter().any(|m| m.eq_ignore_ascii_case(&info.name)))
        .map(|p| p.name.as_str())
        .collect();
    Ok(Json(json!({
        "info": info,
        "dependents": dependents,
        "overrides": pairs(&a.plugins.overrides[i]),
        "overriddenBy": pairs(&a.plugins.overridden_by[i]),
        "loot": loot.get(&info.name.to_lowercase()),
    })))
}

/// Finds a plugin's load-order index by name (case-insensitive).
#[napi(catch_unwind)]
pub fn plugin_index(handle: u32, name: String) -> napi::Result<Option<u32>> {
    let s = session(handle)?;
    let a = analysis(&s)?;
    Ok(a.plugins.find(&name).map(|p| p.index))
}

// ----- reports -------------------------------------------------------------------------

/// SKSE report; `target` is a game version, `next` (the next unknown update, default)
/// or `none` (JSON, see `SkseReport`).
#[napi(catch_unwind, ts_return_type = "unknown")]
pub fn session_skse_report(handle: u32, target: Option<String>) -> napi::Result<Json> {
    let s = session(handle)?;
    let a = analysis(&s)?;
    let report = match target.as_deref() {
        None | Some("next") => a.skse.clone(),
        Some("none") => a.skse_report(None).map_err(err)?,
        Some(t) => a.skse_report(Some(t)).map_err(err)?,
    };
    serde_json::to_value(report).map(Json).map_err(err)
}

/// LOOT result (JSON, see `LootReport`), or the reason it is missing.
#[napi(catch_unwind, ts_return_type = "unknown")]
pub fn session_loot_report(handle: u32) -> napi::Result<Json> {
    let s = session(handle)?;
    let a = analysis(&s)?;
    Ok(Json(match &a.loot {
        Ok(l) => json!({ "ok": true, "report": l }),
        Err(e) => json!({ "ok": false, "error": e }),
    }))
}

// ----- world heatmap --------------------------------------------------------------------

/// Heatmaps built per session handle, for the generation they were built for.
type HeatmapCache = HashMap<u32, (u64, Arc<Heatmap>)>;
static HEATMAPS: LazyLock<Mutex<HeatmapCache>> = LazyLock::new(|| Mutex::new(HashMap::new()));

/// The session's heatmap: built from the plugins on first use (or when `force`d, or after an
/// edit) and kept, so the heights can be asked for later without reading them again.
fn heatmap_of(handle: u32, force: bool) -> napi::Result<Arc<Heatmap>> {
    let s = session(handle)?;
    if !force
        && let Some((generation, map)) = HEATMAPS.lock().map_err(err)?.get(&handle)
        && *generation == s.generation
    {
        return Ok(map.clone());
    }
    let p = &s.profile;
    let inputs = striptease_analysis::plugin_inputs(p, crate::variant(&p.instance));
    let cache = p.instance.data_dir().join("plugins.db");
    let map = Arc::new(striptease_plugins::heatmap::build(&inputs, Some(&cache)));
    HEATMAPS
        .lock()
        .map_err(err)?
        .insert(handle, (s.generation, map.clone()));
    Ok(map)
}

/// Exterior cells the active plugins touch, per worldspace, as JSON text (see
/// `striptease_plugins::heatmap::Heatmap`; without landscape heights, see
/// [`session_heatmap_heights`]). Text, not an object: a large profile has hundreds of
/// thousands of values, more than napi converts into a JS object.
#[napi(ts_return_type = "Promise<string>")]
pub fn session_heatmap(handle: u32, force: Option<bool>) -> AsyncTask<Job<String>> {
    Job::new(move || {
        let map = heatmap_of(handle, force.unwrap_or(false))?;
        serde_json::to_string(&*map).map_err(err)
    })
}

/// Landscape heights of one worldspace of the heatmap (`world` is its `id`) as a JSON array of
/// flat records `x, y, h0 … h24`: the 5×5 height samples per cell, in steps of 8 game units.
#[napi(ts_return_type = "Promise<string>")]
pub fn session_heatmap_heights(handle: u32, world: String) -> AsyncTask<Job<String>> {
    Job::new(move || {
        let map = heatmap_of(handle, false)?;
        serde_json::to_string(&map.heights(&world)).map_err(err)
    })
}

// ----- overwrite markers ----------------------------------------------------------------

/// Overlay deletion markers in the overwrite folder (scanned fresh).
#[napi(catch_unwind, ts_return_type = "unknown")]
pub fn session_whiteouts(handle: u32) -> napi::Result<Json> {
    let s = session(handle)?;
    let list = striptease_deploy::whiteout::find_whiteouts(&s.profile.instance.overwrite_dir);
    serde_json::to_value(list).map(Json).map_err(err)
}

/// Removes the given markers from the overwrite folder; returns how many were removed.
#[napi(catch_unwind)]
pub fn remove_session_whiteouts(handle: u32, paths: Vec<String>) -> napi::Result<u32> {
    let s = session(handle)?;
    let n =
        striptease_deploy::whiteout::remove_whiteouts(&s.profile.instance.overwrite_dir, &paths)
            .map_err(err)?;
    Ok(n as u32)
}

// ----- search --------------------------------------------------------------------------

/// Full-text search over mods (name, notes, tags), plugins and files (JSON, see
/// `SearchResult`).
#[napi(catch_unwind, ts_return_type = "unknown")]
pub fn search_all(handle: u32, query: String, limit: u32) -> napi::Result<Json> {
    let s = session(handle)?;
    let needle = query.trim().to_lowercase();
    let limit = limit.max(1) as usize;
    if needle.is_empty() {
        return Ok(Json(json!({ "mods": [], "plugins": [], "files": [] })));
    }
    let notes = s.shared.view()?;
    let mut mods = Vec::new();
    for (i, m) in s.profile.mods.iter().enumerate() {
        if mods.len() >= limit {
            break;
        }
        if m.is_separator {
            continue;
        }
        let a = notes.annotation(&m.name);
        let field = if m.name.to_lowercase().contains(&needle) {
            Some("name")
        } else if a.is_some_and(|a| a.tags.iter().any(|t| t.to_lowercase().contains(&needle))) {
            Some("tags")
        } else if a.is_some_and(|a| a.notes.to_lowercase().contains(&needle)) {
            Some("notes")
        } else if a.is_some_and(|a| a.summary.to_lowercase().contains(&needle)) {
            Some("summary")
        } else {
            None
        };
        if let Some(field) = field {
            mods.push(json!({ "index": i, "name": m.name, "match": field }));
        }
    }
    let analysis = s.analysis.read().map_err(err)?.clone();
    let plugins: Vec<Value> = analysis
        .iter()
        .flat_map(|a| a.plugins.plugins.iter())
        .filter(|p| p.name.to_lowercase().contains(&needle))
        .take(limit)
        .map(
            |p| json!({ "index": p.index, "name": p.name, "origin": p.origin, "active": p.active }),
        )
        .collect();
    let tree = &s.profile.tree;
    let files: Vec<Value> = tree
        .search(&query, limit)
        .into_iter()
        .map(|n| {
            json!({
                "path": tree.node(n).path(),
                "origin": tree.node(n).winner().map(|o| tree.origins().name(o).to_string()),
            })
        })
        .collect();
    Ok(Json(
        json!({ "mods": mods, "plugins": plugins, "files": files }),
    ))
}

/// Recent entries of the change history in the knowledge base (JSON).
#[napi(catch_unwind, ts_return_type = "unknown")]
pub fn change_history(handle: u32, limit: u32) -> napi::Result<Json> {
    let s = session(handle)?;
    let kb = Knowledge::open(&s.profile.instance.data_dir()).map_err(err)?;
    let list = kb.history(limit).map_err(err)?;
    serde_json::to_value(list).map(Json).map_err(err)
}

// ----- system --------------------------------------------------------------------------

/// Whether overlay deployment can work here (Linux user namespaces, AppArmor) and, if
/// needed, the AppArmor profile text for the given launcher binaries (JSON).
#[napi(catch_unwind, ts_return_type = "unknown")]
pub fn system_status(launcher_paths: Vec<String>) -> napi::Result<Json> {
    #[cfg(target_os = "linux")]
    {
        use striptease_deploy::userns;
        let status = userns::check();
        let bins: Vec<PathBuf> = launcher_paths.iter().map(PathBuf::from).collect();
        let file = PathBuf::from("/etc/apparmor.d").join(userns::PROFILE_NAME);
        Ok(Json(json!({
            "platform": "linux",
            "userns": status,
            "apparmorProfile": status.apparmor_restricted.then(|| userns::apparmor_profile(&bins)),
            "apparmorProfileFile": file.to_string_lossy(),
            "installCommands": status.apparmor_restricted.then(|| userns::install_commands(&file)),
        })))
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = launcher_paths;
        Ok(Json(json!({ "platform": std::env::consts::OS })))
    }
}

#[cfg(test)]
mod tests {
    use super::html_text;

    #[test]
    fn mo2_rich_text_notes() {
        let html = "<!DOCTYPE HTML><html><head><style>p {}</style></head><body><p>First &amp; best</p><p>second<br/>line</p></body></html>";
        assert_eq!(html_text(html), "First & best\nsecond\nline");
    }
}

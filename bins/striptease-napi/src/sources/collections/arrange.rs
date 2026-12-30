//! What the collection says about its mods together: their order, which of them provides a
//! file, the plugins, INI values and LOOT rules. Everything can be done again at any time;
//! what the user has changed in between is kept.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::sync::Arc;

use striptease_analysis::{AnalysisOptions, plugin_inputs};
use striptease_changes::{Operation, RuleSet};
use striptease_collections::order::{self, Edge};
use striptease_collections::state::Report;
use striptease_collections::{Entry, Manifest, State, Store, ini};
use striptease_core::fsutil::{join_case_insensitive, write_atomic};
use striptease_core::mod_folder::hidden::HIDDEN_SUFFIX;
use striptease_core::pluginlist::PluginEntry;
use striptease_core::{EntryState, ModEntry};
use striptease_installer::Archive;
use striptease_plugins::PluginInput;

use crate::data::safe_join;
use crate::edit::{check_writable, commit, list_new_mods};
use crate::manage::{OrderItem, normalize, write_plugins};
use crate::{Session, err, variant};

fn hidden(path: &Path) -> std::path::PathBuf {
    let mut p = path.as_os_str().to_owned();
    p.push(HIDDEN_SUFFIX);
    p.into()
}

/// Makes the files visible again that the collection has hidden. Returns the mods. Files
/// that cannot be renamed now stay in the state, for the next time.
pub(super) fn unhide(s: &Session, state: &mut State) -> Vec<String> {
    let mut touched = Vec::new();
    state.hidden.retain(|(name, file)| {
        let shown = s.profile.instance.mod_path(name).join(file);
        if shown.exists() || !hidden(&shown).exists() {
            return false;
        }
        let renamed = fs::rename(hidden(&shown), &shown).is_ok();
        if renamed {
            touched.push(name.clone());
        }
        !renamed
    });
    touched
}

type ModFiles = Vec<(String, String)>;

/// The files that another mod has to provide: (mod, path), to be hidden in that mod. Files
/// that no other enabled mod has stay. The second list has those in mods of the user's own,
/// which are left alone: other profiles use them, too.
fn overridden(s: &Session, manifest: &Manifest, state: &State) -> (ModFiles, ModFiles) {
    let inst = &s.profile.instance;
    let find = |name: &str, file: &str| -> Option<String> {
        let dir = inst.mod_path(name);
        safe_join(&dir, file).ok()?;
        let path = join_case_insensitive(&dir, file);
        let rel = path.strip_prefix(&dir).ok()?;
        path.is_file()
            .then(|| rel.to_string_lossy().replace('\\', "/"))
    };
    let mut wanted = Vec::new();
    let mut without: HashSet<(&str, String)> = HashSet::new();
    for (m, e) in manifest.mods.iter().zip(&state.entries) {
        if !e.is_installed() {
            continue;
        }
        for file in &m.file_overrides {
            let paths = m.override_paths(file);
            let Some(rel) = paths.iter().find_map(|p| find(&e.mod_name, p)) else {
                continue;
            };
            if without.insert((&e.mod_name, rel.to_lowercase())) {
                wanted.push((e, rel));
            }
        }
    }
    let provided = |rel: &str| {
        s.profile
            .mods
            .iter()
            .filter(|m| m.state == EntryState::Enabled && !m.is_separator)
            .filter(|m| !without.contains(&(m.name.as_str(), rel.to_lowercase())))
            .any(|m| find(&m.name, rel).is_some())
    };
    let (own, hide): (Vec<_>, Vec<_>) = wanted
        .into_iter()
        .filter(|(_, rel)| provided(rel))
        .partition(|(e, _)| e.own);
    let named = |v: Vec<(&Entry, String)>| -> ModFiles {
        v.into_iter()
            .map(|(e, f)| (e.mod_name.clone(), f))
            .collect()
    };
    (named(hide), named(own))
}

/// Pairs of the collection's mods (manifest positions) that have files in common.
fn overlaps(s: &Session, state: &State) -> Vec<Edge> {
    let tree = &s.profile.tree;
    let of: HashMap<_, usize> = state
        .entries
        .iter()
        .enumerate()
        .filter(|(_, e)| e.is_installed())
        .filter_map(|(i, e)| Some((tree.origins().by_name(&e.mod_name)?, i)))
        .collect();
    let mut out = Vec::new();
    for (&origin, &i) in &of {
        let over = tree.conflicts().of_origin(origin).overwrites;
        out.extend(over.iter().filter_map(|(o, _)| Some((*of.get(o)?, i))));
    }
    out.sort_unstable();
    out
}

/// Lists the mods whose folders are new, enabled, and reads the replaced ones again. Their
/// plugins are activated, as other installers look for them.
pub(super) fn list(
    handle: u32,
    s: &Arc<Session>,
    manifest: &Manifest,
    state: &mut State,
) -> napi::Result<Arc<Session>> {
    if state.stale.is_empty() {
        return Ok(s.clone());
    }
    let known: HashSet<&str> = s.profile.mods.iter().map(|m| m.name.as_str()).collect();
    let is_new = |n: &&String| !known.contains(n.as_str());
    let new: Vec<String> = state.stale.iter().filter(is_new).cloned().collect();
    let mut entries = s.profile.entries();
    entries.extend(list_new_mods(s, &new)?);
    let refresh: Vec<&str> = state.stale.iter().map(String::as_str).collect();
    let s = commit(handle, s, entries, &refresh)?;
    plugins(&s, manifest, None, state)?;
    state.stale.clear();
    Ok(s)
}

/// Puts the mods in order and decides who provides the files several of them have.
pub(super) fn mods(
    handle: u32,
    s: &Arc<Session>,
    store: &Store,
    manifest: &Manifest,
    state: &mut State,
) -> napi::Result<Arc<Session>> {
    check_writable(s)?;
    let list: Vec<String> = s.profile.mods.iter().map(|m| m.name.clone()).collect();
    let ours: HashSet<&str> = state.mods().collect();
    let current: Vec<String> = list
        .iter()
        .filter(|n| ours.contains(n.as_str()))
        .cloned()
        .collect();
    let moves = order::users_moves(&state.order, &current, &state.user_order);
    // Mods that are not installed still link the rules of others.
    let names: Vec<String> = state
        .entries
        .iter()
        .enumerate()
        .map(|(i, e)| {
            if e.is_installed() {
                e.mod_name.clone()
            } else {
                format!("/{i}")
            }
        })
        .collect();
    let rules = order::rules(manifest);
    let sorted = order::arrange(&names, &moves, &rules.edges);
    let listed: HashSet<&String> = list.iter().collect();
    let positions: Vec<usize> = sorted
        .order
        .into_iter()
        .filter(|&i| listed.contains(&names[i]))
        .collect();
    let order: Vec<String> = positions.iter().map(|&i| names[i].clone()).collect();

    let mut touched = unhide(s, state);
    let (hide, left_alone) = overridden(s, manifest, state);
    state.hidden.extend(hide.iter().cloned());
    // First, so that no file is forgotten if something fails from here on.
    store.save(state).map_err(err)?;
    for (name, file) in &hide {
        let shown = s.profile.instance.mod_path(name).join(file);
        fs::rename(&shown, hidden(&shown)).map_err(|e| err(format!("{name}: {file}: {e}")))?;
        touched.push(name.clone());
    }

    let mut by_name: HashMap<String, ModEntry> = s
        .profile
        .entries()
        .into_iter()
        .map(|e| (e.name.clone(), e))
        .collect();
    let entries = order::merge(&list, &order)
        .iter()
        .filter_map(|n| by_name.remove(n))
        .collect();
    let refresh: Vec<&str> = touched.iter().map(String::as_str).collect();
    let s = commit(handle, s, entries, &refresh)?;

    let member = |i: usize| manifest.mods[i].name.clone();
    let named = |v: Vec<Edge>| v.into_iter().map(|(a, b)| (member(a), member(b))).collect();
    let user_edges = moves.iter().filter_map(|(a, b)| {
        let at = |n: &String| names.iter().position(|x| x == n);
        Some((at(a)?, at(b)?))
    });
    let edges: Vec<Edge> = user_edges.chain(rules.edges.iter().copied()).collect();
    state.report = Report {
        dropped_rules: named(sorted.dropped),
        unresolved_rules: rules.unresolved,
        undecided: named(order::unordered(names.len(), &edges, &overlaps(&s, state))),
        other: left_alone
            .into_iter()
            .map(|(name, file)| {
                format!("Another mod should provide {file}, but it is not hidden in {name}, which is your own mod")
            })
            .collect(),
        ..Default::default()
    };
    state.order = order;
    state.user_order = moves;
    Ok(s)
}

/// Activates the collection's plugins and puts them in LOOT's order, with the rules of the
/// curator (see [`loot_rules`], which comes first). The manifest lists the plugins, but not in
/// an order that loads: patches can stand before their masters. `opts`: `None` while more mods
/// follow; the plugins are not sorted yet then, only masters come first.
pub(super) fn plugins(
    s: &Session,
    manifest: &Manifest,
    opts: Option<&AnalysisOptions>,
    state: &mut State,
) -> napi::Result<()> {
    let ours: HashSet<&str> = state.mods().collect();
    let known: HashSet<&String> = state.plugin_order.iter().collect();
    let off: HashSet<String> = manifest
        .plugins
        .iter()
        .filter(|p| p.enabled == Some(false))
        .map(|p| p.name.to_lowercase())
        .collect();
    let mut by_key: HashMap<String, OrderItem> = HashMap::new();
    let mut current = Vec::new();
    let mut own: Vec<PluginInput> = Vec::new();
    let v = variant(&s.profile.instance);
    for p in plugin_inputs(&s.profile, v) {
        let key = p.name.to_lowercase();
        let is_ours = !p.implicit && p.origin.as_deref().is_some_and(|o| ours.contains(o));
        let active = if is_ours && !known.contains(&key) {
            !off.contains(&key)
        } else {
            p.active
        };
        let master = p
            .path
            .as_deref()
            .is_some_and(striptease_plugins::loads_as_master);
        let entry = PluginEntry {
            name: p.name.clone(),
            active,
            implicit: p.implicit,
        };
        current.push(key.clone());
        by_key.insert(key, OrderItem { entry, master });
        if is_ours {
            own.push(p);
        }
    }

    let input: Vec<(String, bool)> = current
        .iter()
        .map(|k| &by_key[k].entry)
        .map(|e| (e.name.clone(), e.active))
        .collect();
    let mut names: Vec<String> = own.iter().map(|p| p.name.to_lowercase()).collect();
    match opts.map(|o| striptease_analysis::loot_sort(&s.profile, v, o, &input)) {
        None => {}
        Some(Ok(sorted)) => {
            let at: HashMap<String, usize> = sorted
                .iter()
                .enumerate()
                .map(|(i, n)| (n.to_lowercase(), i))
                .collect();
            // LOOT only sorts active plugins.
            names.sort_by_key(|n| at.get(n).copied().unwrap_or(usize::MAX));
        }
        Some(Err(e)) => state.report.other.push(format!(
            "LOOT could not sort the plugins, sort them on the Plugins page: {e}"
        )),
    }
    let moves = order::users_moves(&state.plugin_order, &current, &state.user_plugin_order);
    // Nothing goes before that: the game does not start with a plugin before its master.
    let mut firm: Vec<(String, String)> = striptease_plugins::analyze(&own, None)
        .plugins
        .iter()
        .flat_map(|p| {
            let to = p.name.to_lowercase();
            p.masters
                .iter()
                .map(move |m| (m.to_lowercase(), to.clone()))
        })
        .collect();
    firm.extend(moves.iter().cloned());
    let chain: Vec<Edge> = (1..names.len()).map(|i| (i - 1, i)).collect();
    let sorted: Vec<String> = order::arrange(&names, &firm, &chain)
        .order
        .into_iter()
        .map(|i| names[i].clone())
        .collect();
    let order = order::merge(&current, &sorted)
        .iter()
        .filter_map(|n| by_key.remove(n))
        .collect();
    let order = normalize(order);
    write_plugins(s, &order)?;
    let own: HashSet<&String> = names.iter().collect();
    state.plugin_order = order
        .iter()
        .map(|o| o.entry.name.to_lowercase())
        .filter(|n| own.contains(n))
        .collect();
    state.user_plugin_order = moves;
    Ok(())
}

/// Sets the INI values of the collection in its profile. Without `archive`, takes them back.
pub(super) fn inis(s: &Session, archive: Option<&Path>, state: &mut State) -> napi::Result<()> {
    let inst = &s.profile.instance;
    let files = variant(inst).ini_files();
    let mut tweaks: HashMap<&str, Vec<ini::Setting>> = HashMap::new();
    if let Some(path) = archive {
        let archive = Archive::open(path).map_err(err)?;
        let mut found: Vec<(&str, usize)> = Vec::new();
        for (i, e) in archive.files() {
            let Some((dir, name)) = e.path.split_once('/') else {
                continue;
            };
            if !dir.eq_ignore_ascii_case("ini tweaks") {
                continue;
            }
            match ini::target(name, files) {
                Some(f) => found.push((f, i)),
                None => state.report.other.push(format!(
                    "The INI tweak \"{name}\" is optional or for another game"
                )),
            }
        }
        let wanted: Vec<usize> = found.iter().map(|(_, i)| *i).collect();
        let read = archive.read(&wanted).map_err(err)?;
        for (f, i) in found {
            let set = read.get(&i).map(|b| ini::settings(b)).unwrap_or_default();
            tweaks.entry(f).or_default().extend(set);
        }
    }
    if tweaks.is_empty() && state.ini.is_empty() {
        return Ok(());
    }
    if !inst.profile_settings(&state.profile).local_settings {
        state.report.other.push(
            "The INI tweaks were left out: the profile has no INI files of its own".to_string(),
        );
        return Ok(());
    }
    check_writable(s)?;
    let dir = inst.profile_dir(&state.profile);
    // All are read before the first one is written.
    let mut changed = Vec::new();
    for f in files {
        let old = state.ini.get(*f).cloned().unwrap_or_default();
        let new = tweaks.remove(f).unwrap_or_default();
        if old.is_empty() && new.is_empty() {
            continue;
        }
        let path = join_case_insensitive(&dir, f);
        let bytes = match fs::read(&path) {
            Ok(b) => b,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            Err(e) => return Err(err(format!("{f} cannot be read: {e}"))),
        };
        changed.push((f, path, ini::update(&bytes, &old, &new)));
    }
    for (f, path, (text, set)) in changed {
        write_atomic(&path, &text).map_err(err)?;
        if set.is_empty() {
            state.ini.remove(*f);
        } else {
            state.ini.insert(f.to_string(), set);
        }
    }
    Ok(())
}

fn rule_source(state: &State) -> String {
    format!("collection:{}", state.slug)
}

/// Replaces the collection's LOOT rules with those of the manifest (`None`: removes them).
/// Rules of others for the same plugin stay, and so do the user's.
pub(super) fn loot_rules(
    s: &Session,
    manifest: Option<&Manifest>,
    opts: &AnalysisOptions,
    state: &mut State,
) -> napi::Result<()> {
    let data_dir = s.profile.instance.data_dir();
    let before = RuleSet::load(&data_dir).map_err(err)?;
    let source = rule_source(state);
    let mut rules = before.clone();
    rules.rules.retain(|r| r.source != source);
    if let Some(m) = manifest.filter(|m| !m.plugin_rules.is_empty()) {
        let v = variant(&s.profile.instance);
        let known: HashSet<String> = plugin_inputs(&s.profile, v)
            .into_iter()
            .map(|p| p.name.to_lowercase())
            .collect();
        let groups: HashSet<String> = striptease_analysis::loot_groups(&s.profile, v, opts)
            .map(|g| g.into_iter().map(|g| g.name).collect())
            .unwrap_or_default();
        let at = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_millis() as i64);
        let left_out = &mut state.report.loot;
        for (plugin, load_after, group) in m.plugin_rules.usable(&known, &groups, left_out) {
            if rules
                .rules
                .iter()
                .any(|x| x.plugin.to_lowercase() == plugin.to_lowercase())
            {
                left_out.push((plugin, "the plugin already has a rule".into()));
                continue;
            }
            let op = Operation::AddLootRule {
                plugin: plugin.clone(),
                load_after,
                group,
                reason: format!("From the collection {}", state.name),
            };
            match rules.apply(&[op], &known, &source, None, at) {
                Ok(c) => rules = c.rules,
                Err(e) => left_out.push((plugin, e.to_string())),
            }
        }
    }
    if rules != before {
        rules.save(&data_dir).map_err(err)?;
    }
    Ok(())
}

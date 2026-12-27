//! Evaluating an installer against a setup: visible steps, plugin types, selections
//! (explicit choices plus the installer's defaults), condition flags and the resulting
//! file list.
//!
//! Evaluation is a pure function of the configuration, the setup ([`Context`]) and the
//! user's choices, so the wizard, recorded choices, reconstruction and re-evaluation
//! all share it.

use std::collections::{BTreeMap, HashMap};

use serde::Serialize;

use crate::config::{
    Condition, FileItem, FileState, GroupKind, ModuleConfig, PluginType, TypeDescriptor, hash,
};

/// The setup an installer is evaluated against.
pub trait Context {
    /// State of a file in the game's `Data` folder (path with `/`, any case). Plugins
    /// (`.esp`/`.esm`/`.esl`) are `Active` when enabled; other files when present.
    fn file_state(&self, path: &str) -> FileState;
    /// Installed game version (`1.6.1170.0`), if known.
    fn game_version(&self) -> Option<String> {
        None
    }
}

/// A context with nothing installed (tests, previews).
pub struct EmptyContext;

impl Context for EmptyContext {
    fn file_state(&self, _: &str) -> FileState {
        FileState::Missing
    }
}

/// Explicit choices: (step, group) → selected plugin indices. Groups without an entry
/// get the installer's defaults.
pub type Choices = HashMap<(usize, usize), Vec<usize>>;

pub type Flags = BTreeMap<String, String>;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupEval {
    pub types: Vec<PluginType>,
    pub selected: Vec<usize>,
    /// What the installer preselects, whatever was chosen.
    pub defaults: Vec<usize>,
    /// No explicit choice: `selected` holds the defaults.
    pub defaulted: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StepEval {
    pub visible: bool,
    pub groups: Vec<GroupEval>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Evaluation {
    pub steps: Vec<StepEval>,
    /// Flags after the last visible step.
    pub flags: Flags,
    /// Flags when each step was entered (decides its visibility and types).
    #[serde(skip)]
    pub flags_at: Vec<Flags>,
    /// `moduleDependencies` hold (otherwise the installer should refuse).
    pub dependencies_met: bool,
}

impl Evaluation {
    pub fn is_selected(&self, step: usize, group: usize, plugin: usize) -> bool {
        self.steps
            .get(step)
            .filter(|s| s.visible)
            .and_then(|s| s.groups.get(group))
            .is_some_and(|g| g.selected.contains(&plugin))
    }
}

fn flag_value<'a>(flags: &'a Flags, name: &str) -> &'a str {
    flags
        .get(name)
        .or_else(|| {
            flags
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case(name))
                .map(|(_, v)| v)
        })
        .map_or("", String::as_str)
}

/// Compares dotted versions numerically (`1.6.1170` ≥ `1.6.640`).
fn version_at_least(have: &str, want: &str) -> bool {
    let parse = |s: &str| -> Vec<u64> {
        s.split(['.', ','])
            .map(|p| p.trim().parse().unwrap_or(0))
            .collect()
    };
    let (h, w) = (parse(have), parse(want));
    for i in 0..h.len().max(w.len()) {
        let (a, b) = (
            h.get(i).copied().unwrap_or(0),
            w.get(i).copied().unwrap_or(0),
        );
        if a != b {
            return a > b;
        }
    }
    true
}

pub fn holds(c: &Condition, flags: &Flags, ctx: &dyn Context) -> bool {
    match c {
        Condition::All(v) => v.iter().all(|c| holds(c, flags, ctx)),
        Condition::Any(v) => v.is_empty() || v.iter().any(|c| holds(c, flags, ctx)),
        Condition::File { path, state } => ctx.file_state(path) == *state,
        Condition::Flag { name, value } => flag_value(flags, name).eq_ignore_ascii_case(value),
        Condition::Game { version } => ctx
            .game_version()
            .is_none_or(|have| version_at_least(&have, version)),
        Condition::Always => true,
    }
}

pub fn plugin_type(t: &TypeDescriptor, flags: &Flags, ctx: &dyn Context) -> PluginType {
    match t {
        TypeDescriptor::Fixed(t) => *t,
        TypeDescriptor::Dynamic { default, patterns } => patterns
            .iter()
            .find(|(c, _)| holds(c, flags, ctx))
            .map_or(*default, |(_, t)| *t),
    }
}

/// The installer's preselection for a group.
fn defaults(kind: GroupKind, types: &[PluginType]) -> Vec<usize> {
    let usable = |i: &usize| types[*i].usable();
    let all = 0..types.len();
    match kind {
        GroupKind::SelectAll => all.filter(usable).collect(),
        GroupKind::SelectAny => all
            .filter(|&i| matches!(types[i], PluginType::Required | PluginType::Recommended))
            .collect(),
        GroupKind::SelectAtLeastOne => {
            let v: Vec<usize> = all
                .clone()
                .filter(|&i| matches!(types[i], PluginType::Required | PluginType::Recommended))
                .collect();
            if v.is_empty() {
                all.filter(usable).take(1).collect()
            } else {
                v
            }
        }
        GroupKind::SelectExactlyOne | GroupKind::SelectAtMostOne => {
            let pick = all
                .clone()
                .find(|&i| types[i] == PluginType::Required)
                .or_else(|| all.clone().find(|&i| types[i] == PluginType::Recommended));
            match (pick, kind) {
                (Some(i), _) => vec![i],
                (None, GroupKind::SelectExactlyOne) => all.filter(usable).take(1).collect(),
                _ => Vec::new(),
            }
        }
    }
}

/// Makes a selection obey the group's rules: required plugins are always in,
/// unusable ones never; single-choice groups keep one; "at least one"/"exactly one"
/// fall back to the defaults when empty.
fn normalize(kind: GroupKind, types: &[PluginType], chosen: &[usize]) -> Vec<usize> {
    let n = types.len();
    let mut sel: Vec<usize> = chosen
        .iter()
        .copied()
        .filter(|&i| i < n && types[i].usable())
        .collect();
    sel.sort_unstable();
    sel.dedup();
    match kind {
        GroupKind::SelectAll => return (0..n).filter(|&i| types[i].usable()).collect(),
        GroupKind::SelectExactlyOne | GroupKind::SelectAtMostOne => {
            if let Some(r) = (0..n).find(|&i| types[i] == PluginType::Required) {
                return vec![r];
            }
            sel.truncate(1);
        }
        GroupKind::SelectAny | GroupKind::SelectAtLeastOne => {
            for (i, t) in types.iter().enumerate() {
                if *t == PluginType::Required && !sel.contains(&i) {
                    sel.push(i);
                }
            }
            sel.sort_unstable();
        }
    }
    if sel.is_empty()
        && matches!(
            kind,
            GroupKind::SelectExactlyOne | GroupKind::SelectAtLeastOne
        )
    {
        return defaults(kind, types);
    }
    sel
}

/// Evaluates the installer: steps in order, each seeing the flags set by the visible
/// steps before it.
pub fn evaluate(cfg: &ModuleConfig, ctx: &dyn Context, choices: &Choices) -> Evaluation {
    let mut flags = Flags::new();
    let mut steps = Vec::with_capacity(cfg.steps.len());
    let mut flags_at = Vec::with_capacity(cfg.steps.len());
    for (si, step) in cfg.steps.iter().enumerate() {
        flags_at.push(flags.clone());
        let visible = step.visible.as_ref().is_none_or(|c| holds(c, &flags, ctx));
        let mut groups = Vec::with_capacity(step.groups.len());
        for (gi, g) in step.groups.iter().enumerate() {
            let types: Vec<PluginType> = g
                .plugins
                .iter()
                .map(|p| plugin_type(&p.type_descriptor, &flags, ctx))
                .collect();
            let defaults = defaults(g.kind, &types);
            let (selected, defaulted) = match choices.get(&(si, gi)) {
                Some(c) => (normalize(g.kind, &types, c), false),
                None => (defaults.clone(), true),
            };
            groups.push(GroupEval {
                types,
                selected,
                defaults,
                defaulted,
            });
        }
        if visible {
            for (gi, g) in groups.iter().enumerate() {
                for &pi in &g.selected {
                    for (k, v) in &step.groups[gi].plugins[pi].flags {
                        flags.insert(k.clone(), v.clone());
                    }
                }
            }
        }
        steps.push(StepEval { visible, groups });
    }
    let dependencies_met = cfg
        .dependencies
        .as_ref()
        .is_none_or(|c| holds(c, &flags, ctx));
    Evaluation {
        steps,
        flags,
        flags_at,
        dependencies_met,
    }
}

/// Identifies the steps (and which are visible), groups and options with their types, as
/// evaluated. Descriptions, images and files do not count.
pub fn offer(cfg: &ModuleConfig, eval: &Evaluation) -> String {
    let steps: Vec<_> = cfg
        .steps
        .iter()
        .zip(&eval.steps)
        .map(|(s, se)| {
            let groups: Vec<_> = s
                .groups
                .iter()
                .zip(&se.groups)
                .map(|(g, ge)| {
                    let options: Vec<_> =
                        g.plugins.iter().map(|p| &p.name).zip(&ge.types).collect();
                    (&g.name, g.kind, options)
                })
                .collect();
            (&s.name, se.visible, groups)
        })
        .collect();
    // Names and unit enums always serialize.
    hash(&serde_json::to_vec(&steps).unwrap_or_default())
}

/// The file items to install, in installation order: required files, the selected
/// plugins' files (plus `alwaysInstall` / `installIfUsable` ones), then conditional
/// installs. Stably sorted by priority, so later items overwrite earlier ones.
pub fn file_items<'a>(
    cfg: &'a ModuleConfig,
    eval: &Evaluation,
    ctx: &dyn Context,
) -> Vec<&'a FileItem> {
    let mut out: Vec<&FileItem> = cfg.required_files.iter().collect();
    for (si, step) in cfg.steps.iter().enumerate() {
        let se = &eval.steps[si];
        for (gi, g) in step.groups.iter().enumerate() {
            let ge = &se.groups[gi];
            for (pi, p) in g.plugins.iter().enumerate() {
                let selected = se.visible && ge.selected.contains(&pi);
                for f in &p.files {
                    if selected
                        || f.always_install
                        || (f.install_if_usable && se.visible && ge.types[pi].usable())
                    {
                        out.push(f);
                    }
                }
            }
        }
    }
    for c in &cfg.conditional {
        if holds(&c.condition, &eval.flags, ctx) {
            out.extend(c.files.iter());
        }
    }
    out.sort_by_key(|f| f.priority);
    out
}

/// One archive entry as seen by the installer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SourceEntry {
    /// Path relative to the FOMOD root, `/` separators, original case.
    pub path: String,
    pub size: u64,
    pub crc: Option<u32>,
}

/// Index of archive entries by lowercased path.
pub struct SourceIndex<'a> {
    entries: &'a [SourceEntry],
    by_path: HashMap<String, usize>,
    /// Sorted lowercased paths with their entry index (prefix search for folders).
    sorted: Vec<(String, usize)>,
}

impl<'a> SourceIndex<'a> {
    pub fn new(entries: &'a [SourceEntry]) -> Self {
        let mut sorted: Vec<(String, usize)> = entries
            .iter()
            .enumerate()
            .map(|(i, e)| (e.path.to_lowercase(), i))
            .collect();
        sorted.sort();
        let by_path = sorted.iter().map(|(p, i)| (p.clone(), *i)).collect();
        SourceIndex {
            entries,
            by_path,
            sorted,
        }
    }

    pub fn entries(&self) -> &'a [SourceEntry] {
        self.entries
    }

    /// Entries under a folder (`""` = everything), with their path below it.
    fn under(&self, folder: &str) -> impl Iterator<Item = (usize, &str)> + '_ {
        let prefix = if folder.is_empty() {
            String::new()
        } else {
            format!("{}/", folder.to_lowercase())
        };
        let start = self
            .sorted
            .partition_point(|(p, _)| p.as_str() < prefix.as_str());
        let plen = prefix.len();
        self.sorted[start..]
            .iter()
            .take_while(move |(p, _)| p.starts_with(&prefix))
            .map(move |&(_, i)| (i, &self.entries[i].path[plen..]))
    }

    fn file(&self, path: &str) -> Option<usize> {
        self.by_path.get(&path.to_lowercase()).copied()
    }
}

/// The concrete result of an installation: destination path (mod-relative, `/`) →
/// archive entry index. Later items win; the first spelling of a destination is kept.
#[derive(Debug, Clone, Default)]
pub struct InstallPlan {
    pub files: Vec<(String, usize)>,
    /// File items whose source is not in the archive (`source` strings).
    pub missing: Vec<String>,
}

pub fn plan(items: &[&FileItem], index: &SourceIndex<'_>) -> InstallPlan {
    let mut out: Vec<(String, usize)> = Vec::new();
    let mut at: HashMap<String, usize> = HashMap::new();
    let mut missing = Vec::new();
    let mut put = |dest: String, entry: usize, out: &mut Vec<(String, usize)>| {
        let key = dest.to_lowercase();
        match at.get(&key) {
            Some(&k) => out[k].1 = entry,
            None => {
                at.insert(key, out.len());
                out.push((dest, entry));
            }
        }
    };
    for f in items {
        if f.folder {
            let mut any = false;
            for (i, rest) in index.under(&f.source) {
                any = true;
                let dest = if f.destination.is_empty() {
                    rest.to_string()
                } else {
                    format!("{}/{rest}", f.destination)
                };
                put(dest, i, &mut out);
            }
            if !any {
                missing.push(f.source.clone());
            }
        } else {
            match index.file(&f.source) {
                Some(i) => put(f.destination.clone(), i, &mut out),
                None => missing.push(f.source.clone()),
            }
        }
    }
    InstallPlan {
        files: out,
        missing,
    }
}

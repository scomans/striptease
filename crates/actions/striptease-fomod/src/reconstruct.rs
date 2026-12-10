//! Reconstructing the choices of a FOMOD installation from the archive and the files in
//! the mod folder (PLAN 4.6.5).
//!
//! Every option's files are known from the archive listing (path, size, CRC). The
//! search starts from the installer's defaults, then improves group by group: each
//! alternative selection of a group is evaluated in full (later steps' visibility and
//! conditional installs follow from flags) and kept if the predicted file set matches
//! the installed one better. The score is the F1 measure of predicted vs installed
//! files, comparing paths and sizes; files whose alternatives have the same size are
//! compared by CRC (read from disk only for those).
//!
//! The final score is the confidence. Groups where no alternative made a difference
//! (options without files and without effect on later files) are reported as
//! uncertain.

use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet};

use crate::config::{FileItem, ModuleConfig};
use crate::eval::{Choices, Context, SourceEntry, SourceIndex, evaluate, file_items, plan};
use crate::record::{Record, RecordSource};

/// A file in the installed mod folder.
#[derive(Debug, Clone)]
pub struct InstalledFile {
    pub size: u64,
}

pub struct Installed<'a> {
    /// Lowercased mod-relative path → file.
    pub files: HashMap<String, InstalledFile>,
    /// Computes a file's CRC-32 (lowercased path) when sizes cannot tell options apart.
    pub crc: &'a dyn Fn(&str) -> Option<u32>,
}

pub struct Reconstruction {
    pub record: Record,
    pub confidence: f32,
    /// Choices for the wizard.
    pub choices: Choices,
}

/// Destination and archive entry, both as indices (destinations are interned
/// lowercased paths).
type Resolved = Vec<(u32, u32)>;

struct Scorer<'a> {
    cfg: &'a ModuleConfig,
    ctx: &'a dyn Context,
    entries: &'a [SourceEntry],
    installed: &'a Installed<'a>,
    /// Lowercased destination paths by id.
    dests: Vec<String>,
    /// Every file item of the configuration, resolved against the archive once.
    resolved: HashMap<*const FileItem, Resolved>,
    /// Destinations where options install files of equal size but different CRC.
    ambiguous: HashSet<u32>,
    /// (destination, entry) → does the installed file match?
    matches: RefCell<HashMap<(u32, u32), bool>>,
    crc_cache: RefCell<HashMap<u32, Option<u32>>>,
    /// Scratch: per destination the generation it was last written in and its entry.
    slots: RefCell<Vec<(u32, u32)>>,
    generation: Cell<u32>,
}

impl<'a> Scorer<'a> {
    fn new(
        cfg: &'a ModuleConfig,
        ctx: &'a dyn Context,
        index: &SourceIndex<'a>,
        installed: &'a Installed<'a>,
    ) -> Self {
        let mut ids: HashMap<String, u32> = HashMap::new();
        let mut dests: Vec<String> = Vec::new();
        let mut resolved: HashMap<*const FileItem, Resolved> = HashMap::new();
        let all_items = cfg
            .required_files
            .iter()
            .chain(
                cfg.steps
                    .iter()
                    .flat_map(|s| &s.groups)
                    .flat_map(|g| &g.plugins)
                    .flat_map(|p| &p.files),
            )
            .chain(cfg.conditional.iter().flat_map(|c| &c.files));
        for it in all_items {
            let p = plan(&[it], index);
            let r: Resolved = p
                .files
                .into_iter()
                .map(|(d, e)| {
                    let key = d.to_lowercase();
                    let id = *ids.entry(key.clone()).or_insert_with(|| {
                        dests.push(key);
                        (dests.len() - 1) as u32
                    });
                    (id, e as u32)
                })
                .collect();
            resolved.insert(it as *const FileItem, r);
        }
        let entries = index.entries();
        let mut by_dest: HashMap<u32, Vec<u32>> = HashMap::new();
        for r in resolved.values() {
            for &(d, e) in r {
                let v = by_dest.entry(d).or_default();
                if !v.contains(&e) {
                    v.push(e);
                }
            }
        }
        let ambiguous = by_dest
            .into_iter()
            .filter(|(_, v)| {
                v.iter().enumerate().any(|(a, &x)| {
                    v[a + 1..].iter().any(|&y| {
                        let (x, y) = (&entries[x as usize], &entries[y as usize]);
                        x.size == y.size && x.crc != y.crc
                    })
                })
            })
            .map(|(d, _)| d)
            .collect();
        let n = dests.len();
        Scorer {
            cfg,
            ctx,
            entries,
            installed,
            dests,
            resolved,
            ambiguous,
            matches: Default::default(),
            crc_cache: Default::default(),
            slots: RefCell::new(vec![(0, 0); n]),
            generation: Cell::new(0),
        }
    }

    fn matches(&self, dest: u32, entry: u32) -> bool {
        if let Some(&m) = self.matches.borrow().get(&(dest, entry)) {
            return m;
        }
        let path = &self.dests[dest as usize];
        let e = &self.entries[entry as usize];
        let m = match self.installed.files.get(path) {
            None => false,
            Some(f) if f.size != e.size => false,
            Some(_) => match e.crc.filter(|_| self.ambiguous.contains(&dest)) {
                Some(want) => {
                    let got = *self
                        .crc_cache
                        .borrow_mut()
                        .entry(dest)
                        .or_insert_with(|| (self.installed.crc)(path));
                    got.is_none_or(|g| g == want)
                }
                None => true,
            },
        };
        self.matches.borrow_mut().insert((dest, entry), m);
        m
    }

    fn score(&self, choices: &Choices) -> f32 {
        let eval = evaluate(self.cfg, self.ctx, choices);
        let items = file_items(self.cfg, &eval, self.ctx);
        let g = self.generation.get().wrapping_add(1).max(1);
        self.generation.set(g);
        let mut touched: Vec<u32> = Vec::new();
        {
            let mut slots = self.slots.borrow_mut();
            for it in items {
                let Some(r) = self.resolved.get(&(it as *const FileItem)) else {
                    continue;
                };
                for &(d, e) in r {
                    let slot = &mut slots[d as usize];
                    if slot.0 != g {
                        touched.push(d);
                    }
                    *slot = (g, e);
                }
            }
        }
        let slots = self.slots.borrow();
        let hits = touched
            .iter()
            .filter(|&&d| self.matches(d, slots[d as usize].1))
            .count();
        let total = touched.len() + self.installed.files.len();
        if total == 0 {
            return 1.0;
        }
        2.0 * hits as f32 / total as f32
    }
}

/// All selections worth trying for a group (single-choice groups: every option and
/// none; multi-choice: the current one with each option toggled).
fn alternatives(kind_single: bool, n: usize, current: &[usize]) -> Vec<Vec<usize>> {
    if kind_single {
        let mut v: Vec<Vec<usize>> = (0..n).map(|i| vec![i]).collect();
        v.push(Vec::new());
        v
    } else {
        (0..n)
            .map(|i| {
                let mut s = current.to_vec();
                match s.iter().position(|&x| x == i) {
                    Some(p) => {
                        s.remove(p);
                    }
                    None => {
                        s.push(i);
                        s.sort_unstable();
                    }
                }
                s
            })
            .collect()
    }
}

pub fn reconstruct(
    cfg: &ModuleConfig,
    ctx: &dyn Context,
    entries: &[SourceEntry],
    installed: &Installed<'_>,
) -> Reconstruction {
    let index = SourceIndex::new(entries);
    let scorer = Scorer::new(cfg, ctx, &index, installed);

    let mut choices = Choices::new();
    let mut best = scorer.score(&choices);
    let mut seen_effect: HashSet<(usize, usize)> = HashSet::new();
    for _pass in 0..3 {
        let mut improved = false;
        for (si, step) in cfg.steps.iter().enumerate() {
            let eval = evaluate(cfg, ctx, &choices);
            if !eval.steps[si].visible {
                continue;
            }
            for (gi, g) in step.groups.iter().enumerate() {
                let current = eval.steps[si].groups[gi].selected.clone();
                let mut group_best = (best, current.clone());
                for alt in alternatives(g.kind.single(), g.plugins.len(), &current) {
                    let mut c = choices.clone();
                    c.insert((si, gi), alt.clone());
                    let s = scorer.score(&c);
                    if (s - best).abs() > f32::EPSILON {
                        seen_effect.insert((si, gi));
                    }
                    if s > group_best.0 + 1e-6 {
                        group_best = (s, alt);
                    }
                }
                choices.insert((si, gi), group_best.1);
                if group_best.0 > best + 1e-6 {
                    best = group_best.0;
                    improved = true;
                }
            }
        }
        if !improved {
            break;
        }
    }

    let eval = evaluate(cfg, ctx, &choices);
    let mut record = Record::from_eval(cfg, &eval);
    let p = plan(&file_items(cfg, &eval, ctx), &index);
    record.files = p.files.into_iter().map(|(d, _)| d).collect();
    record.source = RecordSource::Reconstructed;
    record.confidence = Some(best);
    record.uncertain = cfg
        .steps
        .iter()
        .enumerate()
        .filter(|(si, _)| eval.steps[*si].visible)
        .flat_map(|(si, s)| {
            s.groups.iter().enumerate().filter_map({
                let seen = &seen_effect;
                move |(gi, g)| {
                    let multi_option = g.plugins.iter().filter(|p| !p.name.is_empty()).count() > 1;
                    (multi_option && !seen.contains(&(si, gi)))
                        .then(|| format!("{} / {}", s.name, g.name))
                }
            })
        })
        .collect();
    Reconstruction {
        record,
        confidence: best,
        choices,
    }
}

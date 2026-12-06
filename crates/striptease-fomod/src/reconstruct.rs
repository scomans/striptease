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

use std::collections::{HashMap, HashSet};

use crate::config::ModuleConfig;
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

struct Scorer<'a> {
    cfg: &'a ModuleConfig,
    ctx: &'a dyn Context,
    index: SourceIndex<'a>,
    installed: &'a Installed<'a>,
    /// Destination paths where options install files of equal size but different CRC.
    ambiguous: HashSet<String>,
    crc_cache: std::cell::RefCell<HashMap<String, Option<u32>>>,
}

impl Scorer<'_> {
    fn matches(&self, dest: &str, e: &SourceEntry) -> bool {
        let Some(f) = self.installed.files.get(dest) else {
            return false;
        };
        if f.size != e.size {
            return false;
        }
        if self.ambiguous.contains(dest)
            && let Some(want) = e.crc
        {
            let got = *self
                .crc_cache
                .borrow_mut()
                .entry(dest.to_string())
                .or_insert_with(|| (self.installed.crc)(dest));
            return got.is_none_or(|g| g == want);
        }
        true
    }

    fn score(&self, choices: &Choices) -> f32 {
        let eval = evaluate(self.cfg, self.ctx, choices);
        let items = file_items(self.cfg, &eval, self.ctx);
        let p = plan(&items, &self.index);
        let entries = self.index.entries();
        let hits = p
            .files
            .iter()
            .filter(|(d, i)| self.matches(&d.to_lowercase(), &entries[*i]))
            .count();
        let total = p.files.len() + self.installed.files.len();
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
    // Destinations that more than one archive file can produce with the same size.
    let mut by_dest: HashMap<String, Vec<usize>> = HashMap::new();
    {
        let all_items: Vec<&crate::config::FileItem> = cfg
            .required_files
            .iter()
            .chain(
                cfg.steps
                    .iter()
                    .flat_map(|s| &s.groups)
                    .flat_map(|g| &g.plugins)
                    .flat_map(|p| &p.files),
            )
            .chain(cfg.conditional.iter().flat_map(|c| &c.files))
            .collect();
        for it in all_items {
            let p = plan(&[it], &index);
            for (d, i) in p.files {
                let v = by_dest.entry(d.to_lowercase()).or_default();
                if !v.contains(&i) {
                    v.push(i);
                }
            }
        }
    }
    let ambiguous = by_dest
        .into_iter()
        .filter(|(_, v)| {
            v.iter().enumerate().any(|(a, &x)| {
                v[a + 1..].iter().any(|&y| {
                    entries[x].size == entries[y].size && entries[x].crc != entries[y].crc
                })
            })
        })
        .map(|(d, _)| d)
        .collect();
    let scorer = Scorer {
        cfg,
        ctx,
        index,
        installed,
        ambiguous,
        crc_cache: Default::default(),
    };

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
    let p = plan(&file_items(cfg, &eval, ctx), &scorer.index);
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

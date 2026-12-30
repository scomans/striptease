//! Recorded installer choices (PLAN 4.6.5) and imports from MO2 plugins.
//!
//! Choices are stored by name (step, group, option), not by index, so they survive
//! installer updates that add or reorder options. Matching back to a configuration
//! falls back to group and option names when a step was renamed or is unknown (the
//! imported formats do not always carry step names).

use std::collections::{BTreeMap, HashMap};

use serde::{Deserialize, Serialize};

use crate::config::ModuleConfig;
use crate::eval::{Choices, Evaluation, offer};

/// Where a record came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum RecordSource {
    /// Installed with S.T.R.I.P.T.E.A.S.E.
    #[default]
    Installer,
    /// Reconstructed from the archive and the installed files.
    Reconstructed,
    /// MO2 plugin "FOMOD Plus" (`meta.ini`, `[Plugins] FOMOD%20Plus\fomod`).
    FomodPlus,
    /// MO2 Improved (`plugins/data/mo2_improved_fomod_choices.json`).
    Mo2Improved,
    /// MO2 plugin "Remember Installation Choices".
    RememberChoices,
    /// The curator's choices in a Nexus collection.
    Collection,
    /// Marked as a FOMOD install by hand, without choices.
    Manual,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordGroup {
    pub name: String,
    pub chosen: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordStep {
    /// Empty when unknown (some imports only know the page index).
    pub name: String,
    pub groups: Vec<RecordGroup>,
}

/// One installation's choices.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Record {
    #[serde(default)]
    pub source: RecordSource,
    #[serde(default)]
    pub module: String,
    #[serde(default)]
    pub version: String,
    /// `xxh3:` hash of `ModuleConfig.xml` (empty for imports).
    #[serde(default)]
    pub config_hash: String,
    /// `xxh3:` hash of what the installer offered (empty for imports and older records).
    #[serde(default)]
    pub offer: String,
    /// Archive file name it was installed from.
    #[serde(default)]
    pub archive: String,
    /// 0–1 for reconstructed records.
    #[serde(default)]
    pub confidence: Option<f32>,
    /// Visible steps with their groups and chosen options.
    #[serde(default)]
    pub steps: Vec<RecordStep>,
    #[serde(default)]
    pub flags: BTreeMap<String, String>,
    /// Installed files (mod-relative paths).
    #[serde(default)]
    pub files: Vec<String>,
    /// Groups the reconstruction could not decide ("step / group").
    #[serde(default)]
    pub uncertain: Vec<String>,
}

fn same(a: &str, b: &str) -> bool {
    a.trim().eq_ignore_ascii_case(b.trim())
}

impl Record {
    /// Builds a record from an evaluation (visible steps only).
    pub fn from_eval(cfg: &ModuleConfig, eval: &Evaluation) -> Self {
        Self::from_groups(cfg, eval, |_| true)
    }

    /// The record of an existing installation whose choices were worked out afterwards:
    /// only the groups in `known`. The others stay unknown (not "default chosen"), so an
    /// update still asks about them.
    pub fn from_known(cfg: &ModuleConfig, eval: &Evaluation, known: &Choices) -> Self {
        let mut r = Self::from_groups(cfg, eval, |g| known.contains_key(&g));
        r.steps.retain(|s| !s.groups.is_empty());
        r.source = RecordSource::Reconstructed;
        r
    }

    /// The visible steps with the groups `keep` accepts (by step and group index).
    fn from_groups(
        cfg: &ModuleConfig,
        eval: &Evaluation,
        keep: impl Fn((usize, usize)) -> bool,
    ) -> Self {
        let steps = cfg
            .steps
            .iter()
            .zip(&eval.steps)
            .enumerate()
            .filter(|(_, (_, e))| e.visible)
            .map(|(si, (s, e))| RecordStep {
                name: s.name.clone(),
                groups: s
                    .groups
                    .iter()
                    .zip(&e.groups)
                    .enumerate()
                    .filter(|(gi, _)| keep((si, *gi)))
                    .map(|(_, (g, ge))| RecordGroup {
                        name: g.name.clone(),
                        chosen: ge
                            .selected
                            .iter()
                            .map(|&i| g.plugins[i].name.clone())
                            .collect(),
                    })
                    .collect(),
            })
            .collect();
        Record {
            module: cfg.name.clone(),
            config_hash: cfg.hash.clone(),
            offer: offer(cfg, eval),
            steps,
            flags: eval.flags.clone(),
            ..Default::default()
        }
    }

    /// Does the record carry any choices?
    pub fn has_choices(&self) -> bool {
        self.steps.iter().any(|s| !s.groups.is_empty())
    }

    /// The recorded group for a step/group of `cfg` (by step and group name, then by
    /// group name alone).
    pub fn group_for(&self, step: &str, group: &str) -> Option<&RecordGroup> {
        let eq = |a: &str, b: &str| a.trim().eq_ignore_ascii_case(b.trim());
        self.steps
            .iter()
            .filter(|s| eq(&s.name, step))
            .flat_map(|s| &s.groups)
            .find(|g| eq(&g.name, group))
            .or_else(|| {
                self.steps
                    .iter()
                    .filter(|s| s.name.is_empty() || !self.steps.iter().any(|x| eq(&x.name, step)))
                    .flat_map(|s| &s.groups)
                    .find(|g| eq(&g.name, group))
            })
    }

    /// Was the step shown when the record was made? (`None` when the record has no
    /// step names to tell.)
    pub fn step_seen(&self, step: &str) -> Option<bool> {
        if self.steps.iter().all(|s| s.name.is_empty()) {
            return None;
        }
        Some(
            self.steps
                .iter()
                .any(|s| s.name.trim().eq_ignore_ascii_case(step.trim())),
        )
    }

    /// Turns the record back into choices for `cfg`. Groups the record does not know
    /// keep their defaults.
    pub fn choices(&self, cfg: &ModuleConfig) -> Choices {
        let mut out = Choices::new();
        for (si, s) in cfg.steps.iter().enumerate() {
            for (gi, g) in s.groups.iter().enumerate() {
                let Some(rg) = self.group_for(&s.name, &g.name) else {
                    continue;
                };
                let sel: Vec<usize> = rg
                    .chosen
                    .iter()
                    .filter_map(|c| {
                        g.plugins
                            .iter()
                            .position(|p| p.name.trim().eq_ignore_ascii_case(c.trim()))
                    })
                    .collect();
                out.insert((si, gi), sel);
            }
        }
        out
    }

    /// Groups of `cfg` where the record says that nothing was chosen. (A chosen option the
    /// installer no longer has does not count: something was chosen then.)
    pub fn chose_none(&self, cfg: &ModuleConfig) -> Vec<(usize, usize)> {
        let mut out = Vec::new();
        for (si, s) in cfg.steps.iter().enumerate() {
            for (gi, g) in s.groups.iter().enumerate() {
                if self
                    .group_for(&s.name, &g.name)
                    .is_some_and(|rg| rg.chosen.is_empty())
                {
                    out.push((si, gi));
                }
            }
        }
        out
    }

    /// Chosen options `cfg` does not have (any more).
    pub fn unknown_options(&self, cfg: &ModuleConfig) -> Vec<String> {
        let groups = || {
            cfg.steps
                .iter()
                .flat_map(|s| s.groups.iter().map(move |g| (s, g)))
        };
        let has = |rs: &RecordStep, rg: &RecordGroup, option: &str| {
            groups().any(|(s, g)| {
                self.group_for(&s.name, &g.name) == Some(rg)
                    && (rs.name.is_empty() || same(&rs.name, &s.name) || same(&rg.name, &g.name))
                    && g.plugins.iter().any(|p| same(&p.name, option))
            })
        };
        let mut out = Vec::new();
        for s in &self.steps {
            for g in &s.groups {
                let gone = g.chosen.iter().filter(|c| !has(s, g, c));
                out.extend(gone.map(|c| format!("{} › {} › {c}", s.name, g.name)));
            }
        }
        out
    }

    /// Per option of `cfg`: was it chosen in this record? (`None` for groups the record
    /// does not know.)
    pub fn previous(&self, cfg: &ModuleConfig) -> HashMap<(usize, usize, usize), bool> {
        let mut out = HashMap::new();
        for (si, s) in cfg.steps.iter().enumerate() {
            for (gi, g) in s.groups.iter().enumerate() {
                let Some(rg) = self.group_for(&s.name, &g.name) else {
                    continue;
                };
                for (pi, p) in g.plugins.iter().enumerate() {
                    let chosen = rg
                        .chosen
                        .iter()
                        .any(|c| c.trim().eq_ignore_ascii_case(p.name.trim()));
                    out.insert((si, gi, pi), chosen);
                }
            }
        }
        out
    }
}

// ----- imports ---------------------------------------------------------------------------

#[derive(Deserialize)]
struct FpRoot {
    #[serde(default)]
    steps: Vec<FpStep>,
}
#[derive(Deserialize)]
struct FpStep {
    #[serde(default)]
    name: String,
    #[serde(default)]
    groups: Vec<FpGroup>,
}
#[derive(Deserialize)]
struct FpGroup {
    #[serde(default)]
    name: String,
    #[serde(default)]
    plugins: Vec<String>,
}

/// FOMOD Plus: JSON `{"steps":[{"name","groups":[{"name","plugins":[…]}]}]}` (the
/// value of `[Plugins] FOMOD%20Plus\fomod` in `meta.ini`, already unescaped). An
/// empty object means "installed by FOMOD, choices unknown".
pub fn from_fomod_plus(json: &str) -> Option<Record> {
    let root: FpRoot = serde_json::from_str(json).ok()?;
    Some(Record {
        source: if root.steps.is_empty() {
            RecordSource::Manual
        } else {
            RecordSource::FomodPlus
        },
        steps: root
            .steps
            .into_iter()
            .map(|s| RecordStep {
                name: s.name,
                groups: s
                    .groups
                    .into_iter()
                    .map(|g| RecordGroup {
                        name: g.name,
                        chosen: g.plugins,
                    })
                    .collect(),
            })
            .collect(),
        ..Default::default()
    })
}

/// A Nexus collection's `choices`: `{ type: "fomod", options: [{ name, groups: [{ name,
/// choices: [{ name, idx }] }] }] }`. `None` when there are none.
pub fn from_collection(choices: &serde_json::Value) -> Option<Record> {
    let list = |v: &serde_json::Value| v.as_array().cloned().unwrap_or_default();
    let name = |v: &serde_json::Value| v["name"].as_str().unwrap_or_default().to_string();
    let r = Record {
        source: RecordSource::Collection,
        steps: list(&choices["options"])
            .iter()
            .map(|s| RecordStep {
                name: name(s),
                groups: list(&s["groups"])
                    .iter()
                    .map(|g| RecordGroup {
                        name: name(g),
                        chosen: list(&g["choices"]).iter().map(name).collect(),
                    })
                    .collect(),
            })
            .collect(),
        ..Default::default()
    };
    r.has_choices().then_some(r)
}

/// Choices as lists of `[page, group, option, checked]` (MO2 Improved's format and the
/// normalized form of "Remember Installation Choices"). Pages become unnamed steps.
fn from_rows(rows: &[serde_json::Value], source: RecordSource) -> Record {
    let mut pages: BTreeMap<i64, Vec<RecordGroup>> = BTreeMap::new();
    for r in rows {
        let Some(a) = r.as_array() else { continue };
        let page = a.first().and_then(serde_json::Value::as_i64).unwrap_or(-1);
        let group = a.get(1).and_then(|v| v.as_str()).unwrap_or_default();
        let option = a.get(2).and_then(|v| v.as_str()).unwrap_or_default();
        let checked = a
            .get(3)
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false);
        let groups = pages.entry(page).or_default();
        let i = match groups.iter().position(|g| g.name == group) {
            Some(i) => i,
            None => {
                groups.push(RecordGroup {
                    name: group.to_string(),
                    chosen: Vec::new(),
                });
                groups.len() - 1
            }
        };
        let g = &mut groups[i];
        if checked {
            g.chosen.push(option.to_string());
        }
    }
    Record {
        source,
        steps: pages
            .into_values()
            .map(|groups| RecordStep {
                name: String::new(),
                groups,
            })
            .collect(),
        ..Default::default()
    }
}

/// MO2 Improved's `mo2_improved_fomod_choices.json`: `{ key: { mod, module, archive,
/// choices: [[page, group, option, checked]], … } }`. Returns (mod name, record) for
/// entries keyed by mod (`mod:` keys and entries with a `mod` field).
pub fn from_mo2_improved(json: &str) -> Vec<(String, Record)> {
    let Ok(serde_json::Value::Object(map)) = serde_json::from_str::<serde_json::Value>(json) else {
        return Vec::new();
    };
    let mut out: Vec<(String, Record)> = Vec::new();
    for (key, v) in map {
        let mod_name = v
            .get("mod")
            .and_then(|m| m.as_str())
            .filter(|m| !m.is_empty())
            .map(str::to_string)
            .or_else(|| key.strip_prefix("mod:").map(str::to_string));
        let (Some(name), Some(rows)) = (mod_name, v.get("choices").and_then(|c| c.as_array()))
        else {
            continue;
        };
        let source =
            if v.get("source").and_then(|s| s.as_str()) == Some("Remember Installation Choices") {
                RecordSource::RememberChoices
            } else {
                RecordSource::Mo2Improved
            };
        let mut r = from_rows(rows, source);
        r.module = v
            .get("module")
            .and_then(|m| m.as_str())
            .unwrap_or_default()
            .to_string();
        r.archive = v
            .get("archive")
            .and_then(|m| m.as_str())
            .unwrap_or_default()
            .to_string();
        if !out.iter().any(|(n, _)| n.eq_ignore_ascii_case(&name)) {
            out.push((name, r));
        }
    }
    out
}

/// "Remember Installation Choices" save file: `{"steps":[{"widgetIndex","groups":
/// [{"title","choices":[{"text","isChecked"}]}]}]}`.
pub fn from_remember_choices(json: &str) -> Option<Record> {
    let v: serde_json::Value = serde_json::from_str(json).ok()?;
    let mut rows = Vec::new();
    for step in v.get("steps")?.as_array()? {
        let page = step
            .get("widgetIndex")
            .and_then(serde_json::Value::as_i64)
            .unwrap_or(-1);
        for g in step
            .get("groups")
            .and_then(|g| g.as_array())
            .into_iter()
            .flatten()
        {
            let title = g.get("title").and_then(|t| t.as_str()).unwrap_or_default();
            for c in g
                .get("choices")
                .and_then(|c| c.as_array())
                .into_iter()
                .flatten()
            {
                rows.push(serde_json::json!([
                    page,
                    title,
                    c.get("text").and_then(|t| t.as_str()).unwrap_or_default(),
                    c.get("isChecked")
                        .and_then(serde_json::Value::as_bool)
                        .unwrap_or(false),
                ]));
            }
        }
    }
    let r = from_rows(&rows, RecordSource::RememberChoices);
    r.has_choices().then_some(r)
}

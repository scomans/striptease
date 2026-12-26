//! Re-evaluating recorded installations against the current setup (PLAN 4.6.5, step 1).
//!
//! Only what the setup can change is reported, so deliberate choices do not nag:
//! - options whose type depends on the setup (`dependencyType`) and now evaluate to
//!   Recommended or Required but were not chosen,
//! - chosen options that are now NotUsable (e.g. a patch for a mod that was removed),
//! - steps that are visible now but were not shown at installation time.
//!
//! The setup excludes the mod itself (its own files did not exist when it was
//! installed), which the caller's [`Context`] takes care of.

use serde::Serialize;

use crate::config::{GroupKind, ModuleConfig, PluginType, TypeDescriptor};
use crate::eval::{Context, evaluate};
use crate::record::Record;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ReviewKind {
    /// Not chosen, now recommended.
    Recommended,
    /// Not chosen, now required.
    Required,
    /// Chosen, now not usable.
    NotUsable,
    /// The step is visible now but was not shown at installation.
    NewStep,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewItem {
    pub kind: ReviewKind,
    pub step: String,
    pub group: String,
    /// Option name (empty for [`ReviewKind::NewStep`]).
    pub option: String,
    pub description: String,
    /// The recorded choice, when it is recommended as well and the group takes only one
    /// option: no choice can follow every recommendation then, so the item is no advice
    /// to change anything (e.g. one option per game version, each for "this or newer").
    pub chosen_instead: Option<String>,
}

impl ReviewItem {
    /// Stable key for dismissing an item.
    pub fn key(&self) -> String {
        format!(
            "{:?}|{}|{}|{}",
            self.kind,
            self.step.to_lowercase(),
            self.group.to_lowercase(),
            self.option.to_lowercase()
        )
    }
}

pub fn review(cfg: &ModuleConfig, record: &Record, ctx: &dyn Context) -> Vec<ReviewItem> {
    if !record.has_choices() {
        return Vec::new();
    }
    let choices = record.choices(cfg);
    let eval = evaluate(cfg, ctx, &choices);
    let mut out = Vec::new();
    for (si, step) in cfg.steps.iter().enumerate() {
        let se = &eval.steps[si];
        if !se.visible {
            continue;
        }
        if record.step_seen(&step.name) == Some(false) {
            out.push(ReviewItem {
                kind: ReviewKind::NewStep,
                step: step.name.clone(),
                group: String::new(),
                option: String::new(),
                description: String::new(),
                chosen_instead: None,
            });
            continue;
        }
        for (gi, g) in step.groups.iter().enumerate() {
            let Some(rg) = record.group_for(&step.name, &g.name) else {
                continue;
            };
            let is_chosen = |name: &str| {
                rg.chosen
                    .iter()
                    .any(|c| c.trim().eq_ignore_ascii_case(name.trim()))
            };
            let one_only = matches!(
                g.kind,
                GroupKind::SelectExactlyOne | GroupKind::SelectAtMostOne
            );
            let recommended_choice = g
                .plugins
                .iter()
                .zip(&se.groups[gi].types)
                .find(|(p, t)| one_only && **t == PluginType::Recommended && is_chosen(&p.name))
                .map(|(p, _)| &p.name);
            for (pi, p) in g.plugins.iter().enumerate() {
                let chosen = is_chosen(&p.name);
                let dynamic = matches!(p.type_descriptor, TypeDescriptor::Dynamic { .. });
                let t = se.groups[gi].types[pi];
                let kind = match (chosen, t) {
                    (false, PluginType::Recommended) if dynamic => ReviewKind::Recommended,
                    (false, PluginType::Required) if dynamic => ReviewKind::Required,
                    (true, PluginType::NotUsable) => ReviewKind::NotUsable,
                    _ => continue,
                };
                out.push(ReviewItem {
                    kind,
                    step: step.name.clone(),
                    group: g.name.clone(),
                    option: p.name.clone(),
                    description: p.description.chars().take(400).collect(),
                    chosen_instead: recommended_choice
                        .filter(|_| kind == ReviewKind::Recommended)
                        .cloned(),
                });
            }
        }
    }
    out
}

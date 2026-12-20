//! The `labelMods` change set operation (PLAN Phase 3): adds categories to the `meta.ini` of
//! mods and tags to the knowledge base, so Claude can sort unlabelled mods and the user
//! approves the result first.
//!
//! Only ever adds. A mod keeps its categories and tags, and keeps its primary category when
//! it has one; categories must exist in `categories.dat`. Snapshots do not cover `meta.ini`,
//! so applying records what each mod had before (`undo`), and undoing puts that back.

use std::collections::{BTreeSet, HashSet};

use serde_json::{Value, json};
use striptease_changes::ops::{LabelItem, Operation, Part, normalize_tag};

use crate::analysis::update_annotation;
use crate::categories::{
    apply_categories, raw_category, restore_raw_category, write_mod_categories,
};
use crate::edit::{check_writable, reload_meta};
use crate::shared::ModView;
use crate::{Session, err, session};

/// What one mod has before and after the operation.
pub(crate) struct Label {
    name: String,
    index: usize,
    categories: (Vec<u32>, Vec<u32>),
    tags: (Vec<String>, Vec<String>),
}

impl Label {
    fn categories_changed(&self) -> bool {
        self.categories.0 != self.categories.1
    }

    fn tags_changed(&self) -> bool {
        self.tags.0 != self.tags.1
    }

    fn changed(&self) -> bool {
        self.categories_changed() || self.tags_changed()
    }
}

fn category_id(s: &Session, name: &str) -> napi::Result<u32> {
    let wanted = name.trim().to_lowercase();
    let hits: Vec<u32> = s
        .profile
        .categories
        .iter()
        .filter(|c| c.name.to_lowercase() == wanted)
        .map(|c| c.id)
        .collect();
    match hits.as_slice() {
        [id] => Ok(*id),
        [] => {
            let known: Vec<&str> = s
                .profile
                .categories
                .iter()
                .take(15)
                .map(|c| c.name.as_str())
                .collect();
            Err(err(format!(
                "unknown category \"{name}\": only categories from categories.dat can be used (for example {})",
                known.join(", ")
            )))
        }
        _ => Err(err(format!(
            "category \"{name}\" exists more than once in categories.dat"
        ))),
    }
}

fn plan_item(s: &Session, notes: &ModView<'_>, item: &LabelItem) -> napi::Result<Label> {
    let index = s
        .profile
        .mods
        .iter()
        .position(|m| m.name == item.mod_name)
        .ok_or_else(|| err(format!("no mod named \"{}\"", item.mod_name)))?;
    let m = &s.profile.mods[index];
    if m.is_separator || m.state == striptease_core::EntryState::Unmanaged {
        return Err(err(format!(
            "\"{}\" is a separator or unmanaged: it cannot be labelled",
            item.mod_name
        )));
    }
    let ids = item
        .categories
        .iter()
        .map(|c| category_id(s, c))
        .collect::<napi::Result<Vec<u32>>>()?;
    // The primary category is only set for a mod that has none yet.
    let primary = match (&item.primary, m.meta.categories.is_empty()) {
        (Some(p), true) => Some(category_id(s, p)?),
        _ => None,
    };
    let before = m.meta.categories.clone();
    let after = apply_categories(&before, &ids, "add", primary);
    let tags_before = notes
        .annotation(&m.name)
        .map(|a| a.tags.clone())
        .unwrap_or_default();
    let tags_after: BTreeSet<String> = tags_before
        .iter()
        .cloned()
        .chain(item.tags.iter().map(|t| normalize_tag(t)))
        .filter(|t| !t.is_empty())
        .collect();
    Ok(Label {
        name: m.name.clone(),
        index,
        categories: (before, after),
        tags: (tags_before, tags_after.into_iter().collect()),
    })
}

/// Resolves the label items of `ops` against the instance. Unknown mods or categories and a
/// mod listed twice are errors, so the proposer can fix them right away.
pub(crate) fn plan(s: &Session, ops: &[Operation]) -> napi::Result<Vec<Label>> {
    let notes = s.shared.view()?;
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for op in ops {
        let Operation::LabelMods { items, .. } = op else {
            continue;
        };
        for item in items {
            if !seen.insert(item.mod_name.clone()) {
                return Err(err(format!(
                    "\"{}\" is labelled twice: put everything for a mod into one item",
                    item.mod_name
                )));
            }
            out.push(plan_item(s, &notes, item)?);
        }
    }
    Ok(out)
}

fn category_names(s: &Session, ids: &[u32]) -> Vec<String> {
    ids.iter()
        .map(|id| {
            s.profile
                .categories
                .iter()
                .find(|c| c.id == *id)
                .map_or_else(|| format!("#{id}"), |c| c.name.clone())
        })
        .collect()
}

/// Rows for the preview: what changes, per mod.
pub(crate) fn preview(s: &Session, labels: &[Label]) -> Vec<Value> {
    labels
        .iter()
        .filter(|l| l.changed())
        .map(|l| {
            json!({
                "mod": l.name,
                "categories": {
                    "before": category_names(s, &l.categories.0),
                    "after": category_names(s, &l.categories.1),
                },
                "tags": { "before": l.tags.0, "after": l.tags.1 },
            })
        })
        .collect()
}

/// Mods that already have everything the operation would add.
pub(crate) fn unchanged(labels: &[Label]) -> Vec<String> {
    labels
        .iter()
        .filter(|l| !l.changed())
        .map(|l| format!("{} already has these labels: nothing to do", l.name))
        .collect()
}

/// Writes the labels. `undo` gets what each mod had before, before anything is written, so a
/// failure half way can still be reverted.
pub(crate) fn apply(handle: u32, ops: &[Operation], undo: &mut Vec<Value>) -> napi::Result<()> {
    if !ops.iter().any(|o| o.part() == Part::Labels) {
        return Ok(());
    }
    let first = session(handle)?;
    let shared = first.shared.clone();
    let _guard = shared.serialize_edits()?;
    let s = session(handle)?;
    check_writable(&s)?;
    let labels: Vec<Label> = plan(&s, ops)?.into_iter().filter(Label::changed).collect();
    for l in &labels {
        // The raw `category` value goes back byte for byte (MO2 writes `"0,"` for "none").
        undo.push(json!({
            "mod": l.name,
            "categories": l.categories.0,
            "categoriesRaw": raw_category(&s, &l.name),
            "tags": l.tags.0,
        }));
    }
    let mut written: Vec<&str> = Vec::new();
    for l in labels.iter().filter(|l| l.categories_changed()) {
        write_mod_categories(&s, &l.name, &l.categories.1)?;
        written.push(&l.name);
    }
    if !written.is_empty() {
        reload_meta(handle, &s, &written)?;
    }
    let s = session(handle)?;
    for l in labels.iter().filter(|l| l.tags_changed()) {
        update_annotation(&s, l.index as u32, |kb, name| kb.set_tags(name, &l.tags.1))?;
    }
    Ok(())
}

/// Puts back what [`apply`] recorded. Returns the mods that are gone and were skipped.
pub(crate) fn revert(handle: u32, records: &[Value]) -> napi::Result<Vec<String>> {
    if records.is_empty() {
        return Ok(Vec::new());
    }
    let first = session(handle)?;
    let shared = first.shared.clone();
    let _guard = shared.serialize_edits()?;
    let s = session(handle)?;
    check_writable(&s)?;
    let mut skipped = Vec::new();
    let mut found: Vec<(usize, &Value)> = Vec::new();
    for r in records {
        let name = r["mod"].as_str().unwrap_or_default();
        match s.profile.mods.iter().position(|m| m.name == name) {
            Some(i) => found.push((i, r)),
            None => skipped.push(name.to_string()),
        }
    }
    let mut written: Vec<&str> = Vec::new();
    for (i, r) in &found {
        let ids: Vec<u32> = r["categories"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|v| v.as_u64().map(|n| n as u32))
                    .collect()
            })
            .unwrap_or_default();
        let m = &s.profile.mods[*i];
        if m.meta.categories == ids {
            continue;
        }
        match r.get("categoriesRaw") {
            // Recorded by apply: the exact value (null: the key was missing).
            Some(raw) => restore_raw_category(&s, &m.name, raw.as_str())?,
            // Records without it: write the ids in MO2's format.
            None => write_mod_categories(&s, &m.name, &ids)?,
        }
        written.push(&m.name);
    }
    if !written.is_empty() {
        reload_meta(handle, &s, &written)?;
    }
    let s = session(handle)?;
    for (i, r) in &found {
        let tags: Vec<String> = r["tags"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|v| v.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default();
        update_annotation(&s, *i as u32, |kb, name| kb.set_tags(name, &tags))?;
    }
    Ok(skipped)
}

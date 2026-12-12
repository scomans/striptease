//! Categories (PLAN Phase 8): MO2's `categories.dat` and the `category` key of each mod's
//! `meta.ini` (comma separated ids, the first one is the primary category, written with
//! a trailing comma like MO2 does). Also the separator of mods (grouping of the SKSE log
//! tab).

use std::collections::HashMap;
use std::fs;
use std::sync::Arc;

use napi::bindgen_prelude::AsyncTask;
use napi_derive::napi;
use striptease_core::qtini::IniEdit;

use crate::analysis;
use crate::edit::{EditResult, check_writable, edit_job, reload_meta};
use crate::{Job, Session, err, session};

#[napi(object)]
pub struct CategoryRow {
    pub id: u32,
    pub name: String,
    /// `0` for top-level categories.
    pub parent: u32,
    /// Mods with this category.
    pub mods: u32,
    /// Mods with this as primary category.
    pub primary: u32,
}

/// The instance's categories with usage counts.
#[napi(catch_unwind)]
pub fn categories_list(handle: u32) -> napi::Result<Vec<CategoryRow>> {
    let s = session(handle)?;
    let mut counts: HashMap<u32, (u32, u32)> = HashMap::new();
    for m in &s.profile.mods {
        for (k, c) in m.meta.categories.iter().enumerate() {
            let e = counts.entry(*c).or_default();
            e.0 += 1;
            if k == 0 {
                e.1 += 1;
            }
        }
    }
    Ok(s.profile
        .categories
        .iter()
        .map(|c| {
            let (mods, primary) = counts.get(&c.id).copied().unwrap_or_default();
            CategoryRow {
                id: c.id,
                name: c.name.clone(),
                parent: c.parent,
                mods,
                primary,
            }
        })
        .collect())
}

/// Category ids of a mod (primary first).
#[napi(catch_unwind)]
pub fn mod_categories(handle: u32, index: u32) -> napi::Result<Vec<u32>> {
    let s = session(handle)?;
    Ok(s.profile
        .mods
        .get(index as usize)
        .map(|m| m.meta.categories.clone())
        .unwrap_or_default())
}

/// Applies `ids` to the mods: `set` replaces (first id = primary), `add` appends missing
/// ones, `remove` takes them away. `primary` makes one of the resulting ids the first.
pub fn apply_categories(
    current: &[u32],
    ids: &[u32],
    mode: &str,
    primary: Option<u32>,
) -> Vec<u32> {
    let mut out: Vec<u32> = match mode {
        "add" => {
            let mut v = current.to_vec();
            v.extend(ids.iter().filter(|i| !current.contains(i)));
            v
        }
        "remove" => current
            .iter()
            .filter(|c| !ids.contains(c))
            .copied()
            .collect(),
        _ => ids.to_vec(),
    };
    out.dedup();
    let mut seen = std::collections::HashSet::new();
    out.retain(|c| *c > 0 && seen.insert(*c));
    if let Some(p) = primary
        && let Some(i) = out.iter().position(|c| *c == p)
    {
        out.remove(i);
        out.insert(0, p);
    }
    out
}

/// MO2's format: `11,4,` (empty when there is none).
pub fn category_value(ids: &[u32]) -> String {
    ids.iter().map(|i| format!("{i},")).collect()
}

/// Writes the category ids of a mod (primary first) into its `meta.ini`.
pub(crate) fn write_mod_categories(s: &Session, name: &str, ids: &[u32]) -> napi::Result<()> {
    let file = s.profile.instance.mod_path(name).join("meta.ini");
    let text = fs::read(&file)
        .map(|b| String::from_utf8_lossy(&b).into_owned())
        .unwrap_or_default();
    let mut e = IniEdit::new(&text);
    e.set("General", "category", &category_value(ids));
    striptease_core::fsutil::write_atomic(&file, e.finish().as_bytes()).map_err(err)
}

/// The `category` value of a mod's `meta.ini` as MO2 wrote it, see `ModMeta::category_raw`.
pub(crate) fn raw_category(s: &Session, name: &str) -> Option<String> {
    s.profile
        .mods
        .iter()
        .find(|m| m.name == name)?
        .meta
        .category_raw
        .clone()
}

/// Puts a value read with [`raw_category`] back, quoted the way MO2 does, or removes the key
/// when it was not there. The rest of the file stays as it is.
pub(crate) fn restore_raw_category(s: &Session, name: &str, raw: Option<&str>) -> napi::Result<()> {
    let file = s.profile.instance.mod_path(name).join("meta.ini");
    let text = fs::read(&file)
        .map(|b| String::from_utf8_lossy(&b).into_owned())
        .unwrap_or_default();
    let mut e = IniEdit::new(&text);
    match raw {
        Some(raw) => e.set("General", "category", raw),
        None => e.remove_where("General", |k| k == "category"),
    };
    striptease_core::fsutil::write_atomic(&file, e.finish().as_bytes()).map_err(err)
}

/// Changes the categories of mods (writes their `meta.ini`).
#[napi(ts_return_type = "Promise<EditResult>")]
pub fn set_mod_categories(
    handle: u32,
    indices: Vec<u32>,
    ids: Vec<u32>,
    mode: String,
    primary: Option<u32>,
) -> AsyncTask<Job<EditResult>> {
    edit_job(handle, move |s| {
        check_writable(s)?;
        let mut names = Vec::new();
        for &i in &indices {
            let m = s
                .profile
                .mods
                .get(i as usize)
                .ok_or_else(|| err("index out of range"))?;
            if m.is_separator || m.state == striptease_core::EntryState::Unmanaged {
                continue;
            }
            let next = apply_categories(&m.meta.categories, &ids, &mode, primary);
            if next == m.meta.categories {
                continue;
            }
            write_mod_categories(s, &m.name, &next)?;
            names.push(m.name.clone());
        }
        let refs: Vec<&str> = names.iter().map(String::as_str).collect();
        reload_meta(handle, s, &refs)
    })
}

#[napi(object)]
pub struct CategoryInput {
    pub id: u32,
    pub name: String,
    pub parent: u32,
}

/// Writes `categories.dat`. Lines of the old format (`id|name|nexusIds|parent`) keep
/// their Nexus ids.
#[napi(ts_return_type = "Promise<EditResult>")]
pub fn save_categories(handle: u32, categories: Vec<CategoryInput>) -> AsyncTask<Job<EditResult>> {
    edit_job(handle, move |s| {
        check_writable(s)?;
        let mut seen = std::collections::HashSet::new();
        for c in &categories {
            if c.id == 0 || !seen.insert(c.id) {
                return Err(err(format!("duplicate or invalid category id {}", c.id)));
            }
            if c.name.trim().is_empty() || c.name.contains(['|', '\n', '\r']) {
                return Err(err(format!("invalid category name {:?}", c.name)));
            }
        }
        let file = s.profile.instance.root.join("categories.dat");
        let old = fs::read(&file)
            .map(|b| String::from_utf8_lossy(&b).into_owned())
            .unwrap_or_default();
        let nexus: HashMap<u32, String> = old
            .lines()
            .filter_map(|l| {
                let f: Vec<&str> = l.trim_end_matches('\r').split('|').collect();
                (f.len() >= 4).then(|| Some((f[0].trim().parse().ok()?, f[2].to_string())))?
            })
            .collect();
        let crlf = old.contains("\r\n");
        let mut out = String::new();
        for c in &categories {
            match nexus.get(&c.id) {
                Some(n) => out.push_str(&format!("{}|{}|{}|{}", c.id, c.name.trim(), n, c.parent)),
                None => out.push_str(&format!("{}|{}|{}", c.id, c.name.trim(), c.parent)),
            }
            out.push_str(if crlf { "\r\n" } else { "\n" });
        }
        if file.is_file() {
            let _ = fs::copy(&file, file.with_extension("dat.bak"));
        }
        striptease_core::fsutil::write_atomic(&file, out.as_bytes()).map_err(err)?;
        reload_meta(handle, s, &[])
    })
}

/// Shows only mods of a category (`0`: mods without one; `null`: all). Returns the
/// number of visible rows.
#[napi(catch_unwind)]
pub fn set_category_filter(handle: u32, id: Option<u32>) -> napi::Result<u32> {
    let s = session(handle)?;
    s.shared.set_category_filter(id)?;
    let (text, flags) = s.filter.read().map_err(err)?.clone();
    analysis::apply_mod_filter(&s, &text, flags)
}

/// The innermost separator (display name, without `_separator`) of each named mod.
#[napi(catch_unwind)]
pub fn mod_separators(handle: u32, names: Vec<String>) -> napi::Result<Vec<Option<String>>> {
    let s = session(handle)?;
    let by_name: HashMap<&str, usize> = s
        .profile
        .mods
        .iter()
        .enumerate()
        .map(|(i, m)| (m.name.as_str(), i))
        .collect();
    let s = Arc::clone(&s);
    Ok(names
        .iter()
        .map(|n| {
            let i = *by_name.get(n.as_str())?;
            let p = s.outline.parent[i]? as usize;
            let name = &s.profile.mods[p].name;
            Some(name.strip_suffix("_separator").unwrap_or(name).to_string())
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn category_edits() {
        assert_eq!(apply_categories(&[4, 9], &[7], "add", None), [4, 9, 7]);
        assert_eq!(apply_categories(&[4, 9], &[4], "remove", None), [9]);
        assert_eq!(
            apply_categories(&[4, 9], &[1, 2, 2], "set", Some(2)),
            [2, 1]
        );
        assert_eq!(apply_categories(&[4], &[], "set", None), Vec::<u32>::new());
        assert_eq!(category_value(&[11, 4]), "11,4,");
        assert_eq!(category_value(&[]), "");
    }
}

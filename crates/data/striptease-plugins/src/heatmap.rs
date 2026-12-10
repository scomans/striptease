//! World heatmap (PLAN Phase 9): how many mods edit each exterior cell.
//!
//! Every active plugin is walked once ([`cells::scan_cells`], cached next to the skim in
//! `.striptease/plugins.db`). Plugins are then folded into one grid per worldspace:
//!
//! - Worldspaces are identified by their defining plugin and object id, so the same world
//!   from different plugins is one map. Its name is the editor id the defining plugin gives
//!   it.
//! - The unit is the *mod*, not the plugin: several plugins of one mod count once. Plugins
//!   from the game's `Data` folder (the base game, DLC, Creation Club) are mod 0.
//! - The last plugin with a `LAND` record decides the relief.

use std::path::Path;
use std::time::Instant;

use rayon::prelude::*;
use rustc_hash::FxHashMap;
use serde::Serialize;

use crate::cells::{CellScan, SAMPLES, scan_cells};
use crate::{PluginInput, cache, file_stamp, ms, open_mapped};

/// Name of mod 0.
pub const BASE_GAME: &str = "(base game)";

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HeatCell {
    pub x: i32,
    pub y: i32,
    /// Mods with a plugin touching the cell (indices into [`Heatmap::mods`], sorted).
    pub mods: Vec<u32>,
    /// Of those: mods that replace the cell's landscape.
    pub land: Vec<u32>,
    /// Plugins touching the cell (including the base game's).
    pub plugins: u32,
    /// Reference and navmesh records the mods (not the base game) place in the cell.
    pub refs: u32,
    /// Landscape heights (see [`crate::cells::CellEdit::heights`]) of the winning plugin. Not
    /// part of the JSON, which is for the overlay; [`Heatmap::heights`] has them.
    #[serde(skip)]
    pub heights: Option<Vec<i16>>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HeatWorld {
    /// `plugin.esm:00003c`, stable between sessions.
    pub id: String,
    pub name: String,
    /// Sorted by `(y, x)`.
    pub cells: Vec<HeatCell>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Heatmap {
    /// Mod names; index 0 is [`BASE_GAME`].
    pub mods: Vec<String>,
    /// Worldspaces with the most cells first.
    pub worlds: Vec<HeatWorld>,
    pub scan_ms: f64,
    pub scanned: u32,
    pub cached: u32,
    /// Active plugins that could not be read.
    pub failed: Vec<String>,
}

impl Heatmap {
    /// Landscape heights of a world as flat records `x, y, h0 … h24` (the 5×5 samples of
    /// [`HeatCell::heights`]), for the cells that have them.
    pub fn heights(&self, world: &str) -> Vec<i32> {
        let Some(w) = self.worlds.iter().find(|w| w.id == world) else {
            return Vec::new();
        };
        let mut out = Vec::new();
        for c in &w.cells {
            if let Some(h) = &c.heights {
                out.extend([c.x, c.y]);
                out.extend(h.iter().map(|&v| i32::from(v)));
            }
        }
        out
    }
}

#[derive(Default)]
struct Acc {
    mods: Vec<u32>,
    land: Vec<u32>,
    plugins: u32,
    refs: u32,
    heights: Option<[i16; SAMPLES]>,
}

#[derive(Default)]
struct WorldAcc {
    name: Option<String>,
    cells: FxHashMap<(i32, i32), Acc>,
}

/// Plugin and object id of a FormID, resolved through the plugin's masters.
fn world_id(scan: &CellScan, own: &str, form_id: u32) -> (String, u32) {
    let owner = scan
        .masters
        .get((form_id >> 24) as usize)
        .map_or(own, String::as_str);
    (owner.to_lowercase(), form_id & 0x00FF_FFFF)
}

fn insert_sorted(v: &mut Vec<u32>, id: u32) {
    if let Err(at) = v.binary_search(&id) {
        v.insert(at, id);
    }
}

/// Folds the plugins' cell scans (in load order) into the map.
fn fold(plugins: &[(&PluginInput, &CellScan)]) -> (Vec<String>, Vec<HeatWorld>) {
    let mut mods = vec![BASE_GAME.to_string()];
    let mut mod_ids: FxHashMap<&str, u32> = FxHashMap::default();
    let mut worlds: FxHashMap<String, WorldAcc> = FxHashMap::default();
    for (input, scan) in plugins {
        let mod_id = match input.origin.as_deref() {
            None => 0,
            Some(name) => *mod_ids.entry(name).or_insert_with(|| {
                mods.push(name.to_string());
                (mods.len() - 1) as u32
            }),
        };
        for (form_id, name) in &scan.world_names {
            let (owner, object) = world_id(scan, &input.name, *form_id);
            if owner == input.name.to_lowercase() {
                let id = format!("{owner}:{object:06x}");
                worlds
                    .entry(id)
                    .or_default()
                    .name
                    .get_or_insert(name.clone());
            }
        }
        for w in &scan.worlds {
            let (owner, object) = world_id(scan, &input.name, w.world);
            let acc = worlds.entry(format!("{owner}:{object:06x}")).or_default();
            for edit in &w.cells {
                let cell = acc.cells.entry((edit.x, edit.y)).or_default();
                insert_sorted(&mut cell.mods, mod_id);
                if edit.land {
                    insert_sorted(&mut cell.land, mod_id);
                }
                cell.plugins += 1;
                if mod_id != 0 {
                    cell.refs += edit.refs;
                }
                if edit.heights.is_some() {
                    cell.heights = edit.heights;
                }
            }
        }
    }
    let mut out: Vec<HeatWorld> = worlds
        .into_iter()
        .map(|(id, acc)| {
            let mut cells: Vec<HeatCell> = acc
                .cells
                .into_iter()
                .map(|((x, y), c)| HeatCell {
                    x,
                    y,
                    mods: c.mods,
                    land: c.land,
                    plugins: c.plugins,
                    refs: c.refs,
                    heights: c.heights.map(|h| h.to_vec()),
                })
                .collect();
            cells.sort_by_key(|c| (c.y, c.x));
            HeatWorld {
                name: acc.name.unwrap_or_else(|| id.clone()),
                id,
                cells,
            }
        })
        .collect();
    out.sort_by(|a, b| {
        b.cells
            .len()
            .cmp(&a.cells.len())
            .then_with(|| a.id.cmp(&b.id))
    });
    (mods, out)
}

/// Builds the map from the active plugins of a load order, using the cache.
pub fn build(inputs: &[PluginInput], cache_path: Option<&Path>) -> Heatmap {
    let t0 = Instant::now();
    let mut cache = cache_path.and_then(|p| cache::ScanCache::open(p).ok());
    let active: Vec<&PluginInput> = inputs
        .iter()
        .filter(|i| i.active && i.path.is_some())
        .collect();
    let keys: Vec<Option<(String, i64, i64)>> = active
        .par_iter()
        .map(|i| {
            let p = i.path.as_ref()?;
            let (size, mtime) = file_stamp(p)?;
            Some((p.to_string_lossy().into_owned(), size, mtime))
        })
        .collect();
    let cached: Vec<Option<CellScan>> = keys
        .iter()
        .map(|k| {
            let (path, size, mtime) = k.as_ref()?;
            cache.as_ref()?.get_cells(path, *size, *mtime)
        })
        .collect();
    let hit: Vec<bool> = cached.iter().map(Option::is_some).collect();
    let scans: Vec<Option<Result<CellScan, String>>> = active
        .par_iter()
        .zip(cached)
        .zip(&keys)
        .map(|((input, cached), key)| match (cached, key) {
            (Some(scan), _) => Some(Ok(scan)),
            (None, Some(_)) => input.path.as_deref().map(|p| {
                let map = open_mapped(p)?;
                scan_cells(&map).map_err(|e| e.to_string())
            }),
            (None, None) => None,
        })
        .collect();
    let fresh: Vec<(&str, i64, i64, &CellScan)> = scans
        .iter()
        .zip(&keys)
        .zip(&hit)
        .filter_map(|((scan, key), hit)| match (scan, key) {
            (Some(Ok(scan)), Some((path, size, mtime))) if !hit => {
                Some((path.as_str(), *size, *mtime, scan))
            }
            _ => None,
        })
        .collect();
    let cached_count = hit.iter().filter(|h| **h).count() as u32;
    let scanned = fresh.len() as u32;
    if let Some(c) = cache.as_mut() {
        let _ = c.put_all_cells(&fresh);
    }

    let mut failed = Vec::new();
    let mut ok = Vec::new();
    for (input, scan) in active.iter().zip(&scans) {
        match scan {
            Some(Ok(s)) => ok.push((*input, s)),
            _ => failed.push(input.name.clone()),
        }
    }
    let (mods, worlds) = fold(&ok);
    Heatmap {
        mods,
        worlds,
        scan_ms: ms(t0.elapsed()),
        scanned,
        cached: cached_count,
        failed,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cells::tests::plugin_with_cell;

    fn write(dir: &Path, name: &str, bytes: &[u8]) -> std::path::PathBuf {
        let p = dir.join(name);
        std::fs::write(&p, bytes).unwrap();
        p
    }

    fn input(
        name: &str,
        path: std::path::PathBuf,
        origin: Option<&str>,
        active: bool,
    ) -> PluginInput {
        PluginInput {
            name: name.into(),
            path: Some(path),
            active,
            implicit: false,
            origin: origin.map(Into::into),
        }
    }

    #[test]
    fn counts_mods_not_plugins_and_skips_inactive_ones() {
        let dir = std::env::temp_dir().join(format!("striptease-heat-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let a = write(&dir, "a.esp", &plugin_with_cell(1, 2));
        let a2 = write(&dir, "a2.esp", &plugin_with_cell(1, 2));
        let b = write(&dir, "b.esp", &plugin_with_cell(1, 2));
        let off = write(&dir, "off.esp", &plugin_with_cell(9, 9));
        let inputs = [
            input("a.esp", a, Some("Mod A"), true),
            input("a2.esp", a2, Some("Mod A"), true),
            input("b.esp", b, Some("Mod B"), true),
            input("off.esp", off, Some("Mod C"), false),
        ];
        let db = dir.join("plugins.db");
        for expected_cached in [0, 3] {
            let map = build(&inputs, Some(&db));
            assert_eq!(map.cached, expected_cached);
            assert_eq!(map.mods, [BASE_GAME, "Mod A", "Mod B"]);
            let [world] = &map.worlds[..] else { panic!() };
            // Defined by Skyrim.esm, which the test plugins name as master.
            assert_eq!(
                (world.id.as_str(), world.name.as_str()),
                ("skyrim.esm:00003c", "skyrim.esm:00003c")
            );
            let [cell] = &world.cells[..] else {
                panic!("inactive plugin leaked")
            };
            assert_eq!((cell.x, cell.y), (1, 2));
            assert_eq!(
                (cell.mods.clone(), cell.land.clone()),
                (vec![1, 2], vec![1, 2])
            );
            assert_eq!((cell.plugins, cell.refs), (3, 6));
            assert!(cell.heights.is_some());
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }
}

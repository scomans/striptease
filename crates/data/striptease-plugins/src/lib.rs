//! Plugin analysis (PLAN 4.6.3): header, masters, flags, ESL eligibility and record
//! conflicts between plugins on FormID level.
//!
//! - Every plugin is skimmed once ([`record::scan_bytes`]); results are cached in
//!   `.striptease/plugins.db` by path, size and mtime.
//! - A record conflict is a record (identified by its defining master and object id)
//!   that two or more **active** plugins override. The defining master itself does not
//!   count: overriding a master's record is what plugins are for. The last plugin in the
//!   load order wins.
//!
//! Field-level differences (which values differ) need the Mutagen helper (Phase 7).

pub mod cache;
pub mod cells;
pub mod heatmap;
pub mod record;

use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, UNIX_EPOCH};

use rayon::prelude::*;
use rustc_hash::FxHashMap;
use serde::Serialize;

pub use record::{PluginScan, ScanError};

/// A plugin of the profile, in load order.
#[derive(Debug, Clone)]
pub struct PluginInput {
    pub name: String,
    /// Where the winning file is; `None` if it is missing.
    pub path: Option<PathBuf>,
    pub active: bool,
    pub implicit: bool,
    /// Mod providing the file (`None` = the game's `Data` folder).
    pub origin: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginInfo {
    /// Position in the load order.
    pub index: u32,
    pub name: String,
    pub active: bool,
    pub implicit: bool,
    pub origin: Option<String>,
    pub missing_file: bool,
    /// Loads as a master (ESM flag or `.esm`/`.esl` extension).
    pub is_master: bool,
    /// Loads as a light plugin (ESL flag or `.esl` extension).
    pub is_light: bool,
    pub header_version: f32,
    pub author: String,
    pub description: String,
    pub masters: Vec<String>,
    /// Masters that are not installed or not active.
    pub missing_masters: Vec<String>,
    /// Masters that load after this plugin.
    pub late_masters: Vec<String>,
    pub records: u32,
    pub new_records: u32,
    pub overrides: u32,
    /// Could be ESL-flagged without renumbering (only meaningful if not light).
    pub esl_eligible: bool,
    /// Records this plugin overrides that another active plugin overrides as well.
    pub conflicts: u32,
    /// Of those: this plugin is the last one (its version is used).
    pub wins: u32,
    /// Of those: a later plugin replaces this plugin's version.
    pub loses: u32,
    pub error: Option<String>,
    /// Light (ESL) although its own records lie outside the light range: the game
    /// renumbers or drops them (PLAN Phase 9, ESL doctor).
    pub esl_out_of_range: bool,
    /// Masters this plugin overrides records of that the master does not define (outside
    /// its own FormID range): typically a patch made before the master was compacted.
    pub stale_master_refs: Vec<StaleMasterRefs>,
}

/// Overrides of records a master does not define.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StaleMasterRefs {
    pub master: String,
    pub records: u32,
    /// The first few FormIDs, as the plugin writes them (`0xIIOOOOOO`).
    pub examples: Vec<String>,
}

impl PluginInfo {
    pub fn has_problem(&self) -> bool {
        self.active
            && (self.missing_file
                || !self.missing_masters.is_empty()
                || !self.late_masters.is_empty()
                || self.error.is_some()
                || self.esl_out_of_range
                || !self.stale_master_refs.is_empty())
    }
}

/// How often two plugins override the same records.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginPair {
    /// Index of the other plugin.
    pub other: u32,
    pub records: u32,
}

#[derive(Debug, Default, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AnalysisStats {
    pub scan_ms: f64,
    pub conflict_ms: f64,
    pub scanned: u32,
    pub cached: u32,
    pub active: u32,
    pub active_light: u32,
    pub active_regular: u32,
    /// Records overridden by two or more active plugins.
    pub conflicted_records: u32,
}

#[derive(Debug, Default)]
pub struct PluginAnalysis {
    pub plugins: Vec<PluginInfo>,
    /// Per plugin: plugins it overrides (it loads later), most shared records first.
    pub overrides: Vec<Vec<PluginPair>>,
    /// Per plugin: plugins that override it (they load later).
    pub overridden_by: Vec<Vec<PluginPair>>,
    pub stats: AnalysisStats,
}

impl PluginAnalysis {
    pub fn find(&self, name: &str) -> Option<&PluginInfo> {
        self.plugins
            .iter()
            .find(|p| p.name.eq_ignore_ascii_case(name))
    }
}

fn ms(d: Duration) -> f64 {
    d.as_secs_f64() * 1000.0
}

fn file_stamp(path: &Path) -> Option<(i64, i64)> {
    let meta = fs::metadata(path).ok()?;
    let mtime = meta
        .modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()?
        .as_nanos() as i64;
    Some((meta.len() as i64, mtime))
}

fn open_mapped(path: &Path) -> Result<memmap2::Mmap, String> {
    let file = fs::File::open(path).map_err(|e| e.to_string())?;
    // SAFETY: read-only mapping; a concurrent truncation would at worst yield a parse
    // error or SIGBUS, which is the documented risk of memory-mapping user files.
    unsafe { memmap2::Mmap::map(&file) }.map_err(|e| e.to_string())
}

fn scan_file(path: &Path) -> Result<PluginScan, String> {
    record::scan_bytes(&open_mapped(path)?).map_err(|e| e.to_string())
}

fn has_ext(name: &str, ext: &str) -> bool {
    name.len() > 4 && name[name.len() - 4..].eq_ignore_ascii_case(ext)
}

/// Whether a plugin loads as a master (ESM flag or `.esm`/`.esl` extension). Reads only
/// the start of the file; [`analyze`] reports the same as [`PluginInfo::is_master`].
pub fn loads_as_master(path: &Path) -> bool {
    let by_name = path
        .extension()
        .is_some_and(|e| e.eq_ignore_ascii_case("esm") || e.eq_ignore_ascii_case("esl"));
    // Record header: type (4 bytes), size (4), flags (4).
    let mut head = [0u8; 12];
    by_name
        || fs::File::open(path)
            .and_then(|mut f| f.read_exact(&mut head))
            .is_ok_and(|()| head.starts_with(b"TES4") && head[8] & 1 != 0)
}

/// Skims all plugins (using the cache) and computes masters, flags and conflicts.
pub fn analyze(inputs: &[PluginInput], cache_path: Option<&Path>) -> PluginAnalysis {
    let t0 = Instant::now();
    let mut cache = cache_path.and_then(|p| cache::ScanCache::open(p).ok());
    let keys: Vec<Option<(String, i64, i64)>> = inputs
        .par_iter()
        .map(|i| {
            let p = i.path.as_ref()?;
            let (size, mtime) = file_stamp(p)?;
            Some((p.to_string_lossy().into_owned(), size, mtime))
        })
        .collect();
    let cached: Vec<Option<PluginScan>> = keys
        .iter()
        .map(|k| {
            let (path, size, mtime) = k.as_ref()?;
            cache.as_ref()?.get(path, *size, *mtime)
        })
        .collect();
    let hit: Vec<bool> = cached.iter().map(Option::is_some).collect();
    let scans: Vec<Option<Result<PluginScan, String>>> = inputs
        .par_iter()
        .zip(cached)
        .zip(&keys)
        .map(|((input, cached), key)| match (cached, key) {
            (Some(scan), _) => Some(Ok(scan)),
            (None, Some(_)) => input.path.as_deref().map(scan_file),
            (None, None) => None,
        })
        .collect();
    let mut stats = AnalysisStats::default();
    let fresh: Vec<(&str, i64, i64, &PluginScan)> = scans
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
    stats.cached = hit.iter().filter(|h| **h).count() as u32;
    stats.scanned = scans.iter().filter(|s| s.is_some()).count() as u32 - stats.cached;
    if let Some(c) = cache.as_mut() {
        let _ = c.put_all(&fresh);
    }
    stats.scan_ms = ms(t0.elapsed());

    let t1 = Instant::now();
    let position: HashMap<String, usize> = inputs
        .iter()
        .enumerate()
        .map(|(i, p)| (p.name.to_lowercase(), i))
        .collect();
    let mut plugins: Vec<PluginInfo> = inputs
        .iter()
        .zip(&scans)
        .enumerate()
        .map(|(i, (input, scan))| {
            let (scan, error) = match scan {
                Some(Ok(s)) => (Some(s), None),
                Some(Err(e)) => (None, Some(e.clone())),
                None => (None, None),
            };
            let default = PluginScan::default();
            let s = scan.unwrap_or(&default);
            let mut missing_masters = Vec::new();
            let mut late_masters = Vec::new();
            for m in &s.masters {
                match position.get(&m.to_lowercase()) {
                    Some(&j) if inputs[j].active && inputs[j].path.is_some() => {
                        if j > i {
                            late_masters.push(m.clone());
                        }
                    }
                    _ => missing_masters.push(m.clone()),
                }
            }
            let is_light = s.is_light_flagged() || has_ext(&input.name, ".esl");
            PluginInfo {
                index: i as u32,
                name: input.name.clone(),
                active: input.active,
                implicit: input.implicit,
                origin: input.origin.clone(),
                missing_file: input.path.is_none(),
                is_master: s.is_master_flagged()
                    || has_ext(&input.name, ".esm")
                    || has_ext(&input.name, ".esl"),
                is_light,
                header_version: s.header_version,
                author: s.author.clone(),
                description: s.description.clone(),
                masters: s.masters.clone(),
                missing_masters,
                late_masters,
                records: s.records,
                new_records: s.new_records,
                overrides: s.overrides.len() as u32,
                esl_eligible: scan.is_some() && !is_light && s.esl_eligible(),
                conflicts: 0,
                wins: 0,
                loses: 0,
                error,
                esl_out_of_range: scan.is_some() && is_light && !s.new_ids_fit_esl(),
                stale_master_refs: Vec::new(),
            }
        })
        .collect();

    // ESL doctor: overrides pointing at records a master does not define. A master's own
    // records lie in [new_min, new_max]; an override outside that range cannot exist in
    // it (compacting a master moves its FormIDs, older patches keep the old ones).
    let own_range: HashMap<String, (u32, u32, u32)> = inputs
        .iter()
        .zip(&scans)
        .filter_map(|(input, scan)| match scan {
            Some(Ok(s)) => Some((
                input.name.to_lowercase(),
                (s.new_records, s.new_min, s.new_max),
            )),
            _ => None,
        })
        .collect();
    for (i, scan) in scans.iter().enumerate() {
        let Some(Ok(s)) = scan else { continue };
        let mut stale: Vec<StaleMasterRefs> = Vec::new();
        for &fid in &s.overrides {
            let Some(master) = s.masters.get((fid >> 24) as usize) else {
                continue;
            };
            let Some(&(count, lo, hi)) = own_range.get(&master.to_lowercase()) else {
                continue;
            };
            let id = fid & 0x00FF_FFFF;
            if count > 0 && (lo..=hi).contains(&id) {
                continue;
            }
            match stale.iter_mut().find(|x| x.master == *master) {
                Some(x) => {
                    x.records += 1;
                    if x.examples.len() < 5 {
                        x.examples.push(format!("{fid:08X}"));
                    }
                }
                None => stale.push(StaleMasterRefs {
                    master: master.clone(),
                    records: 1,
                    examples: vec![format!("{fid:08X}")],
                }),
            }
        }
        plugins[i].stale_master_refs = stale;
    }

    // Conflicts: pack (master id, object id, plugin index) into one u64 per override of
    // an active plugin, sort, and walk runs of equal records.
    let mut master_ids: FxHashMap<String, u64> = FxHashMap::default();
    let mut packed: Vec<u64> = Vec::new();
    for (i, scan) in scans.iter().enumerate() {
        let Some(Ok(s)) = scan else { continue };
        if !inputs[i].active || i > 0xFFFF {
            continue;
        }
        let ids: Vec<u64> = s
            .masters
            .iter()
            .map(|m| {
                let n = master_ids.len() as u64;
                *master_ids.entry(m.to_lowercase()).or_insert(n)
            })
            .collect();
        packed.reserve(s.overrides.len());
        for &fid in &s.overrides {
            let Some(&master) = ids.get((fid >> 24) as usize) else {
                continue;
            };
            packed.push((master << 40) | (u64::from(fid & 0x00FF_FFFF) << 16) | i as u64);
        }
    }
    packed.par_sort_unstable();
    packed.dedup();

    let mut pairs: FxHashMap<(u32, u32), u32> = FxHashMap::default();
    let mut start = 0;
    while start < packed.len() {
        let record = packed[start] >> 16;
        let mut end = start + 1;
        while end < packed.len() && packed[end] >> 16 == record {
            end += 1;
        }
        let run = &packed[start..end];
        if run.len() >= 2 {
            stats.conflicted_records += 1;
            let last = run.len() - 1;
            for (k, &v) in run.iter().enumerate() {
                let p = &mut plugins[(v & 0xFFFF) as usize];
                p.conflicts += 1;
                if k == last {
                    p.wins += 1;
                } else {
                    p.loses += 1;
                }
            }
            // Pairwise counts; very crowded records (e.g. a cell edited by dozens of
            // plugins) are capped to keep this linear in practice.
            let run = &run[run.len().saturating_sub(32)..];
            for (a, &x) in run.iter().enumerate() {
                for &y in &run[a + 1..] {
                    // y loads after x: y overrides x.
                    *pairs
                        .entry(((y & 0xFFFF) as u32, (x & 0xFFFF) as u32))
                        .or_default() += 1;
                }
            }
        }
        start = end;
    }
    let mut overrides = vec![Vec::new(); plugins.len()];
    let mut overridden_by = vec![Vec::new(); plugins.len()];
    for ((later, earlier), records) in pairs {
        overrides[later as usize].push(PluginPair {
            other: earlier,
            records,
        });
        overridden_by[earlier as usize].push(PluginPair {
            other: later,
            records,
        });
    }
    for v in overrides.iter_mut().chain(overridden_by.iter_mut()) {
        v.sort_by(|a, b| b.records.cmp(&a.records).then(a.other.cmp(&b.other)));
    }
    for p in plugins.iter().filter(|p| p.active && !p.missing_file) {
        stats.active += 1;
        if p.is_light {
            stats.active_light += 1;
        } else {
            stats.active_regular += 1;
        }
    }
    stats.conflict_ms = ms(t1.elapsed());
    PluginAnalysis {
        plugins,
        overrides,
        overridden_by,
        stats,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::record::tests::plugin;

    #[test]
    fn masters_and_conflicts() {
        let dir = std::env::temp_dir().join(format!("striptease-plugins-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let write = |name: &str, bytes: Vec<u8>| {
            let p = dir.join(name);
            fs::write(&p, bytes).unwrap();
            p
        };
        let skyrim = write("Skyrim.esm", plugin(&[], 1, 1.7, &[0x100, 0x101, 0x102]));
        // A and B both edit 0x101; B and C both edit 0x102; C needs a missing master.
        let a = write(
            "A.esp",
            plugin(&["Skyrim.esm"], 0, 1.7, &[0x101, 0x0100_0800]),
        );
        let b = write("B.esp", plugin(&["Skyrim.esm"], 0, 1.7, &[0x101, 0x102]));
        let c = write(
            "C.esp",
            plugin(
                &["Skyrim.esm", "Missing.esm"],
                0,
                1.7,
                &[0x102, 0x0200_0005],
            ),
        );
        let off = write("Off.esp", plugin(&["Skyrim.esm"], 0, 1.7, &[0x101]));
        let input = |name: &str, path: PathBuf, active: bool| PluginInput {
            name: name.into(),
            path: Some(path),
            active,
            implicit: false,
            origin: None,
        };
        let inputs = vec![
            input("Skyrim.esm", skyrim, true),
            input("A.esp", a, true),
            input("B.esp", b, true),
            input("Off.esp", off, false),
            input("C.esp", c, true),
        ];
        let cache = dir.join("plugins.db");
        let r = analyze(&inputs, Some(&cache));
        assert_eq!((r.stats.scanned, r.stats.cached), (5, 0));
        assert_eq!(r.stats.conflicted_records, 2);
        let a = r.find("A.esp").unwrap();
        assert_eq!((a.conflicts, a.wins, a.loses), (1, 0, 1));
        assert!(a.esl_eligible);
        let b = r.find("B.esp").unwrap();
        assert_eq!((b.conflicts, b.wins, b.loses), (2, 1, 1));
        let c = r.find("C.esp").unwrap();
        assert_eq!(c.missing_masters, ["Missing.esm"]);
        assert!(c.has_problem());
        assert!(!c.esl_eligible, "object id 0x005 needs header 1.71");
        assert_eq!(
            r.find("Off.esp").unwrap().conflicts,
            0,
            "inactive plugins do not conflict"
        );
        assert_eq!(
            r.overrides[2],
            [PluginPair {
                other: 1,
                records: 1
            }]
        );
        assert_eq!(
            r.overridden_by[2],
            [PluginPair {
                other: 4,
                records: 1
            }]
        );

        // Second run: everything from the cache, same result.
        let r2 = analyze(&inputs, Some(&cache));
        assert_eq!((r2.stats.scanned, r2.stats.cached), (0, 5));
        assert_eq!(r2.stats.conflicted_records, 2);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn esl_doctor() {
        let dir =
            std::env::temp_dir().join(format!("striptease-esl-doctor-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let write = |name: &str, bytes: Vec<u8>| {
            let p = dir.join(name);
            fs::write(&p, bytes).unwrap();
            p
        };
        // The master was compacted: its records are 0x800–0x805 now.
        let master = write("Master.esm", plugin(&[], 1, 1.7, &[0x800, 0x805]));
        // ESL flag (0x200), but its own record 0x1000 is outside the light range.
        let light = write(
            "Light.esp",
            plugin(&["Master.esm"], 0x200, 1.7, &[0x0100_1000]),
        );
        let fine = write(
            "Fine.esp",
            plugin(&["Master.esm"], 0x200, 1.7, &[0x0100_0900]),
        );
        // Made before the compaction: 0x012345 no longer exists in the master.
        let patch = write(
            "Patch.esp",
            plugin(&["Master.esm"], 0, 1.7, &[0x0000_0803, 0x0001_2345]),
        );
        let input = |name: &str, path: PathBuf| PluginInput {
            name: name.into(),
            path: Some(path),
            active: true,
            implicit: false,
            origin: None,
        };
        let r = analyze(
            &[
                input("Master.esm", master),
                input("Light.esp", light),
                input("Fine.esp", fine),
                input("Patch.esp", patch),
            ],
            None,
        );
        let light = r.find("Light.esp").unwrap();
        assert!(light.esl_out_of_range && light.has_problem());
        assert!(!r.find("Fine.esp").unwrap().esl_out_of_range);
        let patch = r.find("Patch.esp").unwrap();
        assert_eq!(
            patch.stale_master_refs,
            [StaleMasterRefs {
                master: "Master.esm".into(),
                records: 1,
                examples: vec!["00012345".into()],
            }]
        );
        assert!(patch.has_problem());
        assert!(r.find("Master.esm").unwrap().stale_master_refs.is_empty());
        fs::remove_dir_all(dir).unwrap();
    }
}

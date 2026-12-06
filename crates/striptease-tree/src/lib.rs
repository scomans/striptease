//! Virtual file tree: which mod provides each file under `Data/`, and which mods lose.
//!
//! M0 prototype: a flat map from normalized (lowercase, `/`-separated) path to the
//! list of providing mods in priority order. Directory nodes, interning and
//! incremental updates follow in Phase 1.

use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::time::{Duration, Instant};

use rayon::prelude::*;

/// Index into [`FileTree::origins`].
pub type OriginId = u32;

/// A source of files, e.g. a mod folder or the overwrite folder.
#[derive(Debug, Clone)]
pub struct Origin {
    pub name: String,
    pub priority: u32,
}

#[derive(Debug, Clone)]
pub struct FileEntry {
    /// Path with original casing, as found in the winning origin.
    pub display_path: Box<str>,
    /// Providing origins from lowest to highest priority; the last one wins.
    pub providers: Vec<OriginId>,
}

impl FileEntry {
    pub fn winner(&self) -> OriginId {
        *self
            .providers
            .last()
            .expect("entry has at least one provider")
    }

    pub fn is_conflicted(&self) -> bool {
        self.providers.len() > 1
    }
}

#[derive(Debug, Default)]
pub struct BuildStats {
    pub scan: Duration,
    pub merge: Duration,
    pub files_scanned: usize,
}

#[derive(Debug, Default)]
pub struct FileTree {
    pub origins: Vec<Origin>,
    pub files: HashMap<Box<str>, FileEntry>,
}

/// Input for building a tree: origin name and folder, ordered from lowest to highest priority.
pub struct OriginSource<'a> {
    pub name: &'a str,
    pub dir: &'a Path,
}

impl FileTree {
    pub fn build(sources: &[OriginSource<'_>]) -> (Self, BuildStats) {
        let t0 = Instant::now();
        let scanned: Vec<Vec<(Box<str>, Box<str>)>> =
            sources.par_iter().map(|s| scan_origin(s.dir)).collect();
        let scan = t0.elapsed();

        let t1 = Instant::now();
        let files_scanned = scanned.iter().map(Vec::len).sum();
        let mut files: HashMap<Box<str>, FileEntry> = HashMap::with_capacity(files_scanned);
        for (id, list) in scanned.into_iter().enumerate() {
            for (key, display) in list {
                files
                    .entry(key)
                    .and_modify(|e| {
                        e.providers.push(id as OriginId);
                        e.display_path = display.clone();
                    })
                    .or_insert_with(|| FileEntry {
                        display_path: display,
                        providers: vec![id as OriginId],
                    });
            }
        }
        let merge = t1.elapsed();

        let origins = sources
            .iter()
            .enumerate()
            .map(|(i, s)| Origin {
                name: s.name.to_string(),
                priority: i as u32,
            })
            .collect();
        (
            Self { origins, files },
            BuildStats {
                scan,
                merge,
                files_scanned,
            },
        )
    }

    pub fn conflicted_files(&self) -> impl Iterator<Item = &FileEntry> {
        self.files.values().filter(|e| e.is_conflicted())
    }

    /// Number of files each origin wins and loses.
    pub fn conflict_summary(&self) -> Vec<(u32, u32)> {
        let mut out = vec![(0u32, 0u32); self.origins.len()];
        for e in self.conflicted_files() {
            let winner = e.winner();
            out[winner as usize].0 += 1;
            for &loser in &e.providers[..e.providers.len() - 1] {
                out[loser as usize].1 += 1;
            }
        }
        out
    }
}

/// Recursively lists files below `root`, returning (normalized key, display path).
/// `meta.ini` at the root of a mod is MO2 metadata and not part of `Data/`.
fn scan_origin(root: &Path) -> Vec<(Box<str>, Box<str>)> {
    let mut out = Vec::new();
    let mut stack = vec![(root.to_path_buf(), String::new())];
    while let Some((dir, prefix)) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            let rel = if prefix.is_empty() {
                name.to_string()
            } else {
                format!("{prefix}/{name}")
            };
            let Ok(ft) = entry.file_type() else { continue };
            if ft.is_dir() {
                stack.push((entry.path(), rel));
            } else if !(prefix.is_empty() && name.eq_ignore_ascii_case("meta.ini")) {
                out.push((rel.to_lowercase().into_boxed_str(), rel.into_boxed_str()));
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(path: &Path) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, b"x").unwrap();
    }

    #[test]
    fn higher_priority_wins_case_insensitively() {
        let tmp = std::env::temp_dir().join(format!("striptease-tree-{}", std::process::id()));
        let low = tmp.join("low");
        let high = tmp.join("high");
        write(&low.join("meta.ini"));
        write(&low.join("Textures/Sky.dds"));
        write(&low.join("only-low.esp"));
        write(&high.join("textures/sky.DDS"));

        let (tree, stats) = FileTree::build(&[
            OriginSource {
                name: "low",
                dir: &low,
            },
            OriginSource {
                name: "high",
                dir: &high,
            },
        ]);
        assert_eq!(stats.files_scanned, 3);
        let sky = &tree.files["textures/sky.dds"];
        assert_eq!(sky.winner(), 1);
        assert_eq!(&*sky.display_path, "textures/sky.DDS");
        assert_eq!(tree.conflict_summary(), vec![(0, 1), (1, 0)]);
        assert!(!tree.files.contains_key("meta.ini"));
        fs::remove_dir_all(tmp).unwrap();
    }
}

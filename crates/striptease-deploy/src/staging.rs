//! Hardlink staging: materializes the winning file of every path into one folder.
//!
//! The staging folder becomes a single overlay layer, which avoids the kernel's limit
//! on the number of lower layers. Directory names follow the casing already present
//! in the game's `Data` folder so the merged view never contains `Textures` and
//! `textures` side by side (Wine would see both).

use std::collections::HashMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use rayon::prelude::*;
use striptease_tree::FileTree;

#[derive(Debug, Default)]
pub struct StageStats {
    pub files: usize,
    pub hardlinked: usize,
    pub copied: usize,
    pub dirs: usize,
    pub elapsed: Duration,
}

/// Resolves the on-disk directory casing for staged paths.
struct DirCasing {
    data_dir: PathBuf,
    /// Lowercase relative dir → relative dir with chosen casing.
    known: Mutex<HashMap<String, String>>,
}

impl DirCasing {
    fn new(data_dir: &Path) -> Self {
        Self {
            data_dir: data_dir.to_path_buf(),
            known: Mutex::new(HashMap::new()),
        }
    }

    /// Returns the relative directory path to use for `rel_dir` (as found in a mod).
    fn resolve(&self, rel_dir: &str) -> String {
        if rel_dir.is_empty() {
            return String::new();
        }
        let key = rel_dir.to_lowercase();
        if let Some(v) = self.known.lock().unwrap().get(&key) {
            return v.clone();
        }
        let (parent, name) = rel_dir.rsplit_once('/').unwrap_or(("", rel_dir));
        let parent = self.resolve(parent);
        let existing = fs::read_dir(self.data_dir.join(&parent))
            .ok()
            .and_then(|it| {
                it.flatten()
                    .map(|e| e.file_name().to_string_lossy().into_owned())
                    .find(|n| n.eq_ignore_ascii_case(name))
            });
        let chosen_name = existing.unwrap_or_else(|| name.to_string());
        let chosen = if parent.is_empty() {
            chosen_name
        } else {
            format!("{parent}/{chosen_name}")
        };
        self.known
            .lock()
            .unwrap()
            .entry(key)
            .or_insert(chosen)
            .clone()
    }
}

/// Rebuilds `staging_dir` from scratch with hardlinks to the winning files.
///
/// `origin_dirs[i]` is the folder of `tree.origins[i]`. Falls back to copying when a
/// hardlink is impossible (e.g. different filesystem).
pub fn build_staging(
    tree: &FileTree,
    origin_dirs: &[PathBuf],
    data_dir: &Path,
    staging_dir: &Path,
) -> io::Result<StageStats> {
    let t0 = Instant::now();
    if staging_dir.exists() {
        fs::remove_dir_all(staging_dir)?;
    }
    fs::create_dir_all(staging_dir)?;

    let casing = DirCasing::new(data_dir);
    // (display path, winning origin) of every file.
    let entries: Vec<(String, usize)> = tree
        .files()
        .filter_map(|n| Some((tree.path(n), tree.winner(n)? as usize)))
        .collect();

    // Create directories first (sequentially, deduplicated), then link files in parallel.
    let mut dirs: Vec<String> = entries
        .iter()
        .filter_map(|(path, _)| path.rsplit_once('/').map(|(d, _)| casing.resolve(d)))
        .collect();
    dirs.sort();
    dirs.dedup();
    for d in &dirs {
        fs::create_dir_all(staging_dir.join(d))?;
    }

    let results: Vec<io::Result<bool>> = entries
        .par_iter()
        .map(|(path, winner)| {
            let src = origin_dirs[*winner].join(path);
            let (dir, name) = path.rsplit_once('/').unwrap_or(("", path));
            let dst = staging_dir.join(casing.resolve(dir)).join(name);
            match fs::hard_link(&src, &dst) {
                Ok(()) => Ok(true),
                Err(err) if err.kind() == io::ErrorKind::AlreadyExists => Ok(true),
                Err(_) => fs::copy(&src, &dst).map(|_| false),
            }
        })
        .collect();

    let mut stats = StageStats {
        files: entries.len(),
        dirs: dirs.len(),
        ..Default::default()
    };
    for r in results {
        if r? {
            stats.hardlinked += 1;
        } else {
            stats.copied += 1;
        }
    }
    stats.elapsed = t0.elapsed();
    Ok(stats)
}

#[cfg(test)]
mod tests {
    use super::*;
    use striptease_tree::OriginSource;

    #[test]
    fn stages_winners_with_data_casing() {
        let root = std::env::temp_dir().join(format!("striptease-stage-{}", std::process::id()));
        let w = |p: &str, c: &str| {
            let p = root.join(p);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(p, c).unwrap();
        };
        w("data/Textures/vanilla.dds", "v");
        w("a/textures/sky.dds", "A");
        w("b/textures/sky.dds", "B");
        w("b/b.esp", "B");
        let (a, b) = (root.join("a"), root.join("b"));
        // Lowest priority first: b wins.
        let (tree, _) = FileTree::build(&[
            OriginSource { name: "a", dir: &a },
            OriginSource { name: "b", dir: &b },
        ]);
        let staging = root.join("staging");
        let stats = build_staging(&tree, &[a, b], &root.join("data"), &staging).unwrap();
        assert_eq!(stats.files, 2);
        assert_eq!(
            fs::read_to_string(staging.join("Textures/sky.dds")).unwrap(),
            "B"
        );
        assert!(!staging.join("textures").exists());
        assert!(staging.join("b.esp").is_file());
        fs::remove_dir_all(&root).unwrap();
    }
}

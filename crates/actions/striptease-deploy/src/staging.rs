//! Hardlink staging: materializes the winning file of every path into one folder.
//!
//! The staging folder becomes a single overlay layer, which avoids the kernel's limit
//! on the number of lower layers. Directory names follow the casing already present
//! in the game's `Data` folder so the merged view never contains `Textures` and
//! `textures` side by side (Wine would see both).
//!
//! [`sync_staging`] updates an existing staging folder incrementally: a manifest next
//! to the folder records which origin provided each staged file and a fingerprint of
//! every origin folder (from the index cache). Only files whose winner changed, whose
//! origin folder changed, or that appeared/disappeared are touched. Without a valid
//! manifest the folder is rebuilt from scratch.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use rayon::prelude::*;
use striptease_tree::{FileTree, NodeId, ROOT};

#[derive(Debug, Default)]
pub struct StageStats {
    pub files: usize,
    pub hardlinked: usize,
    pub copied: usize,
    /// Folders created.
    pub dirs: usize,
    /// Files left untouched by an incremental update.
    pub kept: usize,
    /// Files removed by an incremental update.
    pub removed: usize,
    /// The folder was rebuilt from scratch (no or invalid manifest, or forced).
    pub full_rebuild: bool,
    pub elapsed: Duration,
}

/// Everything [`sync_staging`] needs. `origin_dirs`, `origin_names` and `fingerprints`
/// are indexed by origin id of `tree`.
pub struct StageInput<'a> {
    pub tree: &'a FileTree,
    pub origin_dirs: &'a [PathBuf],
    pub origin_names: &'a [&'a str],
    pub fingerprints: &'a [u64],
    /// Origin whose files are not staged (the overwrite folder, which is the overlay's
    /// upper layer and therefore already on top).
    pub skip_origin: Option<u32>,
    pub data_dir: &'a Path,
    pub staging_dir: &'a Path,
    /// Rebuild from scratch even if a valid manifest exists.
    pub force_full: bool,
    /// Folder of the tree to stage (`ROOT` = everything). Its contents land at the top
    /// of the staging folder; Root Builder uses the mods' `Root/` folder here.
    pub start: NodeId,
    /// Folder left out (the `Root/` folder when it is staged separately).
    pub exclude: Option<NodeId>,
}

const MANIFEST_MAGIC: &str = "striptease-staging 1";

/// A file to stage.
struct Entry {
    /// Path inside the staging folder (directory casing from the game's `Data`).
    staged: String,
    winner: u32,
    /// Path relative to the winner's folder (tree display casing).
    src: String,
}

/// Path of the manifest belonging to a staging folder (a sibling, so it never shows up
/// inside the overlay).
pub fn manifest_path(staging_dir: &Path) -> PathBuf {
    let mut name = staging_dir
        .file_name()
        .map(|n| n.to_os_string())
        .unwrap_or_default();
    name.push(".manifest");
    staging_dir.with_file_name(name)
}

/// Parsed manifest, borrowing from the file contents.
struct Manifest<'t> {
    /// Origin name → fingerprint.
    origins: HashMap<&'t str, u64>,
    /// Staged path → origin name.
    files: HashMap<&'t str, &'t str>,
}

fn parse_manifest(text: &str) -> Option<Manifest<'_>> {
    let mut lines = text.lines();
    if lines.next()? != MANIFEST_MAGIC {
        return None;
    }
    let mut origins = HashMap::new();
    let mut names: Vec<&str> = Vec::new();
    let mut files = HashMap::with_capacity(text.len() / 48);
    for line in lines {
        let (tag, rest) = line.split_once('\t')?;
        match tag {
            "O" => {
                let (fp, name) = rest.split_once('\t')?;
                origins.insert(name, u64::from_str_radix(fp, 16).ok()?);
                names.push(name);
            }
            "F" => {
                let (idx, path) = rest.split_once('\t')?;
                files.insert(path, *names.get(idx.parse::<usize>().ok()?)?);
            }
            _ => return None,
        }
    }
    Some(Manifest { origins, files })
}

fn write_manifest(path: &Path, origins: &[(&str, u64)], files: &[Entry]) -> io::Result<()> {
    use std::fmt::Write as _;
    let mut out = String::with_capacity(files.len() * 64);
    out.push_str(MANIFEST_MAGIC);
    out.push('\n');
    for (name, fp) in origins {
        let _ = writeln!(out, "O\t{fp:x}\t{name}");
    }
    for e in files {
        let _ = writeln!(out, "F\t{}\t{}", e.winner, e.staged);
    }
    striptease_core::fsutil::write_atomic(path, out.as_bytes())
}

/// Collects the files to stage with one walk over the tree. Directory casing is
/// resolved once per folder against the game's `Data` folder.
fn collect_entries(input: &StageInput<'_>) -> Vec<Entry> {
    let tree = input.tree;
    let mut out = Vec::new();
    // (node, staged dir, source dir, Data listing of the staged dir if it exists)
    let src_root = if input.start == ROOT {
        String::new()
    } else {
        tree.node(input.start).path()
    };
    let mut stack: Vec<(NodeId, String, String)> = vec![(input.start, String::new(), src_root)];
    while let Some((dir, staged_dir, src_dir)) = stack.pop() {
        let listing: Option<HashMap<String, String>> =
            fs::read_dir(input.data_dir.join(&staged_dir))
                .ok()
                .map(|it| {
                    it.flatten()
                        .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
                        .filter_map(|e| {
                            let n = e.file_name().into_string().ok()?;
                            Some((n.to_lowercase(), n))
                        })
                        .collect()
                });
        let join = |base: &str, name: &str| {
            if base.is_empty() {
                name.to_string()
            } else {
                format!("{base}/{name}")
            }
        };
        for &child in tree.node(dir).children() {
            if Some(child) == input.exclude {
                continue;
            }
            let name = tree.node(child).name();
            if tree.node(child).is_dir() {
                let chosen = listing
                    .as_ref()
                    .and_then(|l| l.get(&name.to_lowercase()))
                    .map_or(name, String::as_str);
                stack.push((child, join(&staged_dir, chosen), join(&src_dir, name)));
            } else if let Some(winner) = tree.node(child).winner()
                && Some(winner) != input.skip_origin
            {
                out.push(Entry {
                    staged: join(&staged_dir, name),
                    winner,
                    src: join(&src_dir, name),
                });
            }
        }
    }
    out
}

fn link_or_copy(src: &Path, dst: &Path) -> io::Result<bool> {
    match fs::hard_link(src, dst) {
        Ok(()) => Ok(true),
        Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {
            fs::remove_file(dst)?;
            link_or_copy(src, dst)
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => Err(err),
        // Different file system or no hardlink support: copy instead.
        Err(_) => fs::copy(src, dst).map(|_| false),
    }
}

/// Links `todo` into the staging folder (replacing existing files). Returns
/// (hardlinked, copied, created dirs).
fn link_all(input: &StageInput<'_>, todo: &[&Entry]) -> io::Result<(usize, usize, usize)> {
    let mut dirs: Vec<&str> = todo
        .iter()
        .filter_map(|e| e.staged.rsplit_once('/').map(|(d, _)| d))
        .collect();
    dirs.sort_unstable();
    dirs.dedup();
    for d in &dirs {
        fs::create_dir_all(input.staging_dir.join(d))?;
    }
    let results: Vec<io::Result<bool>> = todo
        .par_iter()
        .map(|e| {
            let root = &input.origin_dirs[e.winner as usize];
            let dst = input.staging_dir.join(&e.staged);
            match link_or_copy(&root.join(&e.src), &dst) {
                // The tree shows each folder in the casing of the highest-priority mod
                // that has it; the winning mod may spell it differently.
                Err(err) if err.kind() == io::ErrorKind::NotFound => {
                    let real = striptease_core::fsutil::join_case_insensitive(root, &e.src);
                    link_or_copy(&real, &dst).map_err(|err| {
                        io::Error::new(err.kind(), format!("{}: {err}", real.display()))
                    })
                }
                r => r,
            }
        })
        .collect();
    let (mut linked, mut copied) = (0, 0);
    for r in results {
        if r? {
            linked += 1;
        } else {
            copied += 1;
        }
    }
    Ok((linked, copied, dirs.len()))
}

/// Brings `staging_dir` up to date with the winners in `tree`, touching only what
/// changed since the last call (see module docs).
pub fn sync_staging(input: &StageInput<'_>) -> io::Result<StageStats> {
    let t0 = Instant::now();
    let manifest_file = manifest_path(input.staging_dir);
    let manifest_text = if input.force_full || !input.staging_dir.is_dir() {
        None
    } else {
        fs::read_to_string(&manifest_file).ok()
    };
    let old = manifest_text.as_deref().and_then(parse_manifest);

    let entries = collect_entries(input);
    let origins: Vec<(&str, u64)> = input
        .origin_names
        .iter()
        .zip(input.fingerprints)
        .map(|(n, f)| (*n, *f))
        .collect();
    let mut stats = StageStats {
        files: entries.len(),
        ..Default::default()
    };

    let Some(old) = old else {
        stats.full_rebuild = true;
        if input.staging_dir.exists() {
            fs::remove_dir_all(input.staging_dir)?;
        }
        fs::create_dir_all(input.staging_dir)?;
        let todo: Vec<&Entry> = entries.iter().collect();
        (stats.hardlinked, stats.copied, stats.dirs) = link_all(input, &todo)?;
        write_manifest(&manifest_file, &origins, &entries)?;
        stats.elapsed = t0.elapsed();
        return Ok(stats);
    };

    let unchanged_origin: Vec<bool> = origins
        .iter()
        .map(|(name, fp)| old.origins.get(name) == Some(fp))
        .collect();
    let mut seen: HashSet<&str> = HashSet::with_capacity(entries.len());
    let mut todo: Vec<&Entry> = Vec::new();
    for e in &entries {
        let w = e.winner as usize;
        let keep = old
            .files
            .get(e.staged.as_str())
            .is_some_and(|origin| *origin == input.origin_names[w] && unchanged_origin[w]);
        if keep {
            stats.kept += 1;
        } else {
            todo.push(e);
        }
        seen.insert(&e.staged);
    }

    // Remove files that are no longer staged, then their folders if empty.
    let mut emptied: Vec<PathBuf> = Vec::new();
    for path in old.files.keys() {
        if seen.contains(path) {
            continue;
        }
        let p = input.staging_dir.join(path);
        match fs::remove_file(&p) {
            Ok(()) => stats.removed += 1,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(e),
        }
        if let Some(parent) = p.parent() {
            emptied.push(parent.to_path_buf());
        }
    }
    emptied.sort();
    emptied.dedup();
    // Deepest first, so parents become empty before they are tried.
    emptied.sort_by_key(|p| std::cmp::Reverse(p.components().count()));
    for mut dir in emptied {
        while dir.starts_with(input.staging_dir)
            && dir != input.staging_dir
            && fs::remove_dir(&dir).is_ok()
        {
            dir.pop();
        }
    }

    (stats.hardlinked, stats.copied, stats.dirs) = link_all(input, &todo)?;
    let changed = !todo.is_empty()
        || stats.removed > 0
        || old.origins.len() != origins.len()
        || unchanged_origin.contains(&false);
    if changed {
        write_manifest(&manifest_file, &origins, &entries)?;
    }
    stats.elapsed = t0.elapsed();
    Ok(stats)
}

#[cfg(test)]
mod tests {
    use super::*;
    use striptease_tree::OriginSource;

    /// Names actually stored in `dir`. `Path::exists` cannot tell `Textures` from `textures`
    /// on a case-insensitive file system (NTFS), but the directory listing can.
    fn entry_names(dir: &Path) -> Vec<String> {
        fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect()
    }

    #[test]
    fn stages_winners_with_data_casing() {
        let root = std::env::temp_dir().join(format!("striptease-stage-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let w = |p: &str, c: &str| {
            let p = root.join(p);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(p, c).unwrap();
        };
        w("data/Textures/vanilla.dds", "v");
        w("a/textures/sky.dds", "A");
        w("b/TEXTURES/sky.dds", "B");
        w("b/b.esp", "B");
        w("c/textures/Other.dds", "C");
        let dirs = [root.join("a"), root.join("b"), root.join("c")];
        // Lowest priority first: b wins sky.dds; c (highest) sets the tree's folder casing.
        let (tree, _) = FileTree::build(&[
            OriginSource {
                name: "a",
                dir: &dirs[0],
            },
            OriginSource {
                name: "b",
                dir: &dirs[1],
            },
            OriginSource {
                name: "c",
                dir: &dirs[2],
            },
        ]);
        let staging = root.join("staging");
        let stats = sync_staging(&StageInput {
            tree: &tree,
            origin_dirs: &dirs,
            origin_names: &["a", "b", "c"],
            fingerprints: &[0, 0, 0],
            skip_origin: None,
            data_dir: &root.join("data"),
            staging_dir: &staging,
            start: ROOT,
            exclude: None,
            force_full: false,
        })
        .unwrap();
        assert_eq!(stats.files, 3);
        assert_eq!(
            fs::read_to_string(staging.join("Textures/sky.dds")).unwrap(),
            "B"
        );
        let names = entry_names(&staging);
        assert!(names.contains(&"Textures".to_string()));
        assert!(!names.contains(&"textures".to_string()));
        assert!(staging.join("b.esp").is_file());
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn stages_root_folder_separately() {
        let root = std::env::temp_dir().join(format!("striptease-rootb-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let w = |p: &str| {
            let p = root.join(p);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(p, "x").unwrap();
        };
        w("a/Root/d3d11.dll");
        w("a/Root/enbseries/a.fx");
        w("a/a.esp");
        let dirs = [root.join("a")];
        let (tree, _) = FileTree::build(&[OriginSource {
            name: "a",
            dir: &dirs[0],
        }]);
        let node = tree.node(ROOT).lookup("root").unwrap();
        let input = |staging: &Path, start, exclude, data: &Path| {
            sync_staging(&StageInput {
                tree: &tree,
                origin_dirs: &dirs,
                origin_names: &["a"],
                fingerprints: &[0],
                skip_origin: None,
                data_dir: data,
                staging_dir: staging,
                start,
                exclude,
                force_full: false,
            })
            .unwrap()
        };
        let data = input(
            &root.join("data"),
            ROOT,
            Some(node),
            &root.join("game/Data"),
        );
        assert_eq!(data.files, 1);
        assert!(!root.join("data/Root").exists());
        let game = input(&root.join("rootstage"), node, None, &root.join("game"));
        assert_eq!(game.files, 2);
        assert!(root.join("rootstage/d3d11.dll").is_file());
        assert!(root.join("rootstage/enbseries/a.fx").is_file());
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn incremental_sync_touches_only_changes() {
        let root = std::env::temp_dir().join(format!("striptease-sync-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let w = |p: &str, c: &str| {
            let p = root.join(p);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(p, c).unwrap();
        };
        w("data/Textures/vanilla.dds", "v");
        w("a/textures/sky.dds", "A");
        w("a/a.esp", "A");
        w("b/textures/sky.dds", "B");
        w("b/meshes/x/y.nif", "B");
        w("ow/new.txt", "O");
        let dirs = [root.join("a"), root.join("b"), root.join("ow")];
        let names = ["a", "b", "Overwrite"];
        let staging = root.join("staging/Default");
        let run = |fps: &[u64], force: bool| {
            let (tree, _) = FileTree::build(&[
                OriginSource {
                    name: "a",
                    dir: &dirs[0],
                },
                OriginSource {
                    name: "b",
                    dir: &dirs[1],
                },
                OriginSource {
                    name: "Overwrite",
                    dir: &dirs[2],
                },
            ]);
            sync_staging(&StageInput {
                tree: &tree,
                origin_dirs: &dirs,
                origin_names: &names,
                fingerprints: fps,
                skip_origin: Some(2),
                data_dir: &root.join("data"),
                staging_dir: &staging,
                start: ROOT,
                exclude: None,
                force_full: force,
            })
            .unwrap()
        };
        let s = run(&[1, 1, 1], false);
        assert!(s.full_rebuild);
        assert_eq!(s.files, 3);
        assert!(!staging.join("new.txt").exists(), "overwrite is not staged");
        assert_eq!(
            fs::read_to_string(staging.join("Textures/sky.dds")).unwrap(),
            "B"
        );

        // Nothing changed: nothing touched.
        let s = run(&[1, 1, 1], false);
        assert!(!s.full_rebuild);
        assert_eq!((s.kept, s.hardlinked, s.removed), (3, 0, 0));

        // b loses its mesh and its folder changes: only b's files are relinked.
        fs::remove_dir_all(root.join("b/meshes")).unwrap();
        let s = run(&[1, 2, 1], false);
        assert_eq!((s.kept, s.hardlinked, s.removed), (1, 1, 1));
        assert!(
            !staging.join("meshes").exists(),
            "empty folders are removed"
        );

        // b disappears from the setup: a wins the texture again.
        fs::remove_dir_all(root.join("b")).unwrap();
        let s = run(&[1, 0, 1], false);
        assert_eq!(
            fs::read_to_string(staging.join("Textures/sky.dds")).unwrap(),
            "A"
        );
        assert_eq!(s.files, 2);
        assert!(manifest_path(&staging).ends_with("staging/Default.manifest"));
        fs::remove_dir_all(&root).unwrap();
    }
}

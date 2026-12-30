//! Virtual file tree: which origin (mod or overwrite) provides each file under `Data/`,
//! and which origins lose.
//!
//! Layout: an arena of nodes (directories and files). Names are kept with their original
//! casing for display; lookups go through interned lowercase names, because Skyrim (and
//! Wine) treat paths case-insensitively while Linux file systems do not.
//!
//! Building is split into [`scan_dir`] (I/O, parallel per origin, cacheable) and
//! [`FileTree::from_files`] (pure, single pass in priority order).

use std::path::Path;
use std::time::{Duration, Instant};

use rayon::prelude::*;
use rustc_hash::FxHashMap;
use smallvec::SmallVec;

mod ignore;
mod scan;

use ignore::IgnorePatterns;
pub use scan::{ScanResult, dir_mtime, scan_dir};

/// Index into [`FileTree::origins`]; higher ids have higher priority.
pub type OriginId = u32;
/// Index of a node in the tree. [`ROOT`] is the `Data` folder itself.
pub type NodeId = u32;
pub const ROOT: NodeId = 0;

/// A source of files, e.g. a mod folder or the overwrite folder.
#[derive(Debug, Clone)]
pub struct Origin {
    pub name: String,
}

/// Many strings in one buffer; avoids one heap allocation per name.
#[derive(Debug, Default)]
struct StrArena {
    buf: String,
    spans: Vec<(u32, u32)>,
}

impl StrArena {
    fn push(&mut self, s: &str) -> u32 {
        let start = self.buf.len() as u32;
        self.buf.push_str(s);
        self.spans.push((start, s.len() as u32));
        (self.spans.len() - 1) as u32
    }

    fn get(&self, id: u32) -> &str {
        let (start, len) = self.spans[id as usize];
        &self.buf[start as usize..(start + len) as usize]
    }
}

fn hash_str(s: &str) -> u64 {
    use std::hash::BuildHasher;
    rustc_hash::FxBuildHasher.hash_one(s)
}

/// Interned strings: id ↔ string.
#[derive(Debug, Default)]
struct Interner {
    arena: StrArena,
    table: hashbrown::HashTable<u32>,
}

impl Interner {
    fn find(&self, s: &str) -> Option<u32> {
        self.table
            .find(hash_str(s), |&id| self.arena.get(id) == s)
            .copied()
    }

    fn intern(&mut self, s: &str) -> u32 {
        let hash = hash_str(s);
        let arena = &self.arena;
        if let Some(&id) = self.table.find(hash, |&id| arena.get(id) == s) {
            return id;
        }
        let id = self.arena.push(s);
        let arena = &self.arena;
        self.table
            .insert_unique(hash, id, |&id| hash_str(arena.get(id)));
        id
    }

    fn get(&self, id: u32) -> &str {
        self.arena.get(id)
    }
}

#[derive(Debug)]
struct NodeData {
    /// Display name (casing from the highest-priority origin that provides it), as an
    /// id into [`FileTree::names`].
    name: u32,
    /// Interned lowercase name.
    key: u32,
    parent: NodeId,
    is_dir: bool,
    /// Files: providing origins from lowest to highest priority (the last one wins).
    providers: SmallVec<[OriginId; 2]>,
    /// Directories: children, sorted directories first, then by name.
    children: Vec<NodeId>,
}

#[derive(Debug, Default, Clone, Copy)]
pub struct BuildStats {
    pub scan: Duration,
    pub merge: Duration,
    pub files_scanned: usize,
}

/// Per-origin conflict counts, as shown by MO2's conflict flags.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct OriginSummary {
    /// Files this origin provides.
    pub files: u32,
    /// Files it provides and wins against at least one other origin.
    pub winning: u32,
    /// Files it provides but loses to a higher-priority origin.
    pub losing: u32,
}

/// Which origins one origin overwrites and is overwritten by, with file counts.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct OriginConflicts {
    pub overwrites: Vec<(OriginId, u32)>,
    pub overwritten_by: Vec<(OriginId, u32)>,
}

/// Input for [`FileTree::build`]: origin name and folder.
pub struct OriginSource<'a> {
    pub name: &'a str,
    pub dir: &'a Path,
}

/// Input for [`FileTree::from_files`]: origin name and its file list.
pub struct OriginFiles<'a> {
    pub name: &'a str,
    pub files: &'a [Box<str>],
}

#[derive(Debug)]
pub struct FileTree {
    origin_list: Vec<Origin>,
    nodes: Vec<NodeData>,
    /// Display names.
    names: StrArena,
    /// Interned lowercase names.
    keys: Interner,
    /// (parent, lowercase name) → child.
    index: FxHashMap<(NodeId, u32), NodeId>,
    file_count: usize,
    /// Files whose conflicts do not count (PLAN 4.10 "ignored conflicts"): the winner
    /// still wins, but no origin counts them as winning or losing.
    ignored: rustc_hash::FxHashSet<NodeId>,
}

impl Default for FileTree {
    fn default() -> Self {
        Self::from_files(&[], &[])
    }
}

/// Lowercases a path component, borrowing when it is already lowercase ASCII.
fn lower(s: &str) -> std::borrow::Cow<'_, str> {
    if s.bytes().all(|b| b.is_ascii() && !b.is_ascii_uppercase()) {
        std::borrow::Cow::Borrowed(s)
    } else {
        std::borrow::Cow::Owned(s.to_lowercase())
    }
}

impl FileTree {
    /// Scans all origins in parallel and builds the tree. Origins are ordered from lowest
    /// to highest priority.
    pub fn build(sources: &[OriginSource<'_>]) -> (Self, BuildStats) {
        let t0 = Instant::now();
        let scans: Vec<ScanResult> = sources.par_iter().map(|s| scan_dir(s.dir)).collect();
        let scan = t0.elapsed();
        let t1 = Instant::now();
        let files: Vec<OriginFiles<'_>> = sources
            .iter()
            .zip(&scans)
            .map(|(s, r)| OriginFiles {
                name: s.name,
                files: &r.files,
            })
            .collect();
        let tree = Self::from_files(&files, &[]);
        let stats = BuildStats {
            scan,
            merge: t1.elapsed(),
            files_scanned: scans.iter().map(|s| s.files.len()).sum(),
        };
        (tree, stats)
    }

    /// Builds the tree from file lists, ordered from lowest to highest priority. Conflicts
    /// on files matching an `ignore` glob do not count (see [`Conflicts`]).
    pub fn from_files(origins: &[OriginFiles<'_>], ignore: &[String]) -> Self {
        let mut tree = Self::assemble(origins);
        tree.mark_ignored(ignore);
        tree
    }

    fn assemble(origins: &[OriginFiles<'_>]) -> Self {
        let total: usize = origins.iter().map(|o| o.files.len()).sum();
        let mut tree = Self {
            origin_list: origins
                .iter()
                .map(|o| Origin {
                    name: o.name.to_string(),
                })
                .collect(),
            nodes: Vec::with_capacity(total / 2 + 1),
            names: StrArena::default(),
            keys: Interner::default(),
            index: FxHashMap::default(),
            file_count: 0,
            ignored: Default::default(),
        };
        tree.index.reserve(total / 2);
        let root_key = tree.keys.intern("");
        let root_name = tree.names.push("");
        tree.nodes.push(NodeData {
            name: root_name,
            key: root_key,
            parent: ROOT,
            is_dir: true,
            providers: SmallVec::new(),
            children: Vec::new(),
        });

        let mut buf = String::new();
        for (origin, o) in origins.iter().enumerate() {
            let origin = origin as OriginId;
            // Scans emit files directory by directory: reuse the previous file's folder.
            let mut last_dir: (&str, NodeId) = ("", ROOT);
            for path in o.files {
                let (dir, file) = path.rsplit_once('/').unwrap_or(("", path));
                if file.is_empty() {
                    continue;
                }
                let parent = if dir == last_dir.0 {
                    last_dir.1
                } else {
                    let mut parent = ROOT;
                    for part in dir.split('/').filter(|p| !p.is_empty()) {
                        parent = tree.child_or_insert(parent, part, true, &mut buf);
                    }
                    last_dir = (dir, parent);
                    parent
                };
                let node = tree.child_or_insert(parent, file, false, &mut buf);
                let n = &mut tree.nodes[node as usize];
                if n.providers.last() != Some(&origin) {
                    n.providers.push(origin);
                }
            }
        }

        tree.file_count = tree.nodes.iter().filter(|n| !n.is_dir).count();
        tree.sort_children();
        tree
    }

    fn child_or_insert(
        &mut self,
        parent: NodeId,
        name: &str,
        is_dir: bool,
        buf: &mut String,
    ) -> NodeId {
        buf.clear();
        if name.is_ascii() {
            buf.push_str(name);
            buf.make_ascii_lowercase();
        } else {
            buf.extend(name.chars().flat_map(char::to_lowercase));
        }
        let key = self.keys.intern(buf);
        if let Some(&id) = self.index.get(&(parent, key)) {
            // Later origins have higher priority: their casing is the displayed one.
            let current = self.nodes[id as usize].name;
            if self.names.get(current) != name {
                self.nodes[id as usize].name = self.names.push(name);
            }
            return id;
        }
        let id = self.nodes.len() as NodeId;
        let name = self.names.push(name);
        self.nodes.push(NodeData {
            name,
            key,
            parent,
            is_dir,
            providers: SmallVec::new(),
            children: Vec::new(),
        });
        self.nodes[parent as usize].children.push(id);
        self.index.insert((parent, key), id);
        id
    }

    fn sort_children(&mut self) {
        let mut children: Vec<Vec<NodeId>> = self
            .nodes
            .iter_mut()
            .map(|n| std::mem::take(&mut n.children))
            .collect();
        let nodes = &self.nodes;
        let keys = &self.keys;
        children.par_iter_mut().for_each(|c| {
            c.sort_unstable_by(|&a, &b| {
                let (a, b) = (&nodes[a as usize], &nodes[b as usize]);
                b.is_dir
                    .cmp(&a.is_dir)
                    .then_with(|| keys.get(a.key).cmp(keys.get(b.key)))
            });
        });
        for (n, c) in self.nodes.iter_mut().zip(children) {
            n.children = c;
        }
    }

    pub fn node(&self, id: NodeId) -> Node<'_> {
        Node { tree: self, id }
    }

    pub fn conflicts(&self) -> Conflicts<'_> {
        Conflicts { tree: self }
    }

    pub fn origins(&self) -> Origins<'_> {
        Origins { tree: self }
    }

    // ----- queries -------------------------------------------------------------------

    pub(crate) fn is_conflicted(&self, node: NodeId) -> bool {
        self.node(node).providers().len() > 1 && !self.ignored.contains(&node)
    }

    /// Marks conflicted files matching any pattern as ignored.
    fn mark_ignored(&mut self, patterns: &[String]) {
        let patterns = IgnorePatterns::new(patterns);
        self.ignored.clear();
        if patterns.is_empty() {
            return;
        }
        let hits: Vec<NodeId> = self
            .files()
            .filter(|&n| self.node(n).providers().len() > 1)
            .filter(|&n| {
                let name = self.keys.get(self.nodes[n as usize].key);
                patterns.matches(name, || self.node(n).path().to_lowercase())
            })
            .collect();
        self.ignored.extend(hits);
    }

    #[cfg(test)]
    fn dir_count(&self) -> usize {
        self.nodes.len() - self.file_count
    }

    /// All file nodes, in insertion order.
    pub fn files(&self) -> impl Iterator<Item = NodeId> + '_ {
        self.nodes
            .iter()
            .enumerate()
            .filter(|(_, n)| !n.is_dir)
            .map(|(i, _)| i as NodeId)
    }

    /// Files whose path contains `query` (case-insensitive), at most `limit` results.
    /// Queries without `/` match file names only, which avoids building every path.
    pub fn search(&self, query: &str, limit: usize) -> Vec<NodeId> {
        let q = query.to_lowercase().replace('\\', "/");
        if q.is_empty() {
            return Vec::new();
        }
        let by_name = !q.contains('/');
        self.files()
            .filter(|&n| {
                if by_name {
                    self.keys.get(self.nodes[n as usize].key).contains(&q)
                } else {
                    self.node(n).path().to_lowercase().contains(&q)
                }
            })
            .take(limit)
            .collect()
    }
}

/// A file or folder of a [`FileTree`].
#[derive(Clone, Copy)]
pub struct Node<'a> {
    tree: &'a FileTree,
    id: NodeId,
}

impl<'a> Node<'a> {
    /// Children of a directory (directories first, then files, both sorted by name).
    /// Finds a node below this one by relative path (case-insensitive, `/` or `\` separated).
    pub fn lookup(self, path: &str) -> Option<NodeId> {
        let mut node = self.id;
        for part in path.split(['/', '\\']).filter(|p| !p.is_empty()) {
            let key = self.tree.keys.find(lower(part).as_ref())?;
            node = *self.tree.index.get(&(node, key))?;
        }
        Some(node)
    }

    pub fn children(self) -> &'a [NodeId] {
        &self.tree.nodes[self.id as usize].children
    }

    pub fn name(self) -> &'a str {
        self.tree.names.get(self.tree.nodes[self.id as usize].name)
    }

    #[cfg(test)]
    fn parent(self) -> Option<NodeId> {
        (self.id != ROOT).then(|| self.tree.nodes[self.id as usize].parent)
    }

    pub fn is_dir(self) -> bool {
        self.tree.nodes[self.id as usize].is_dir
    }

    /// Relative path with display casing.
    pub fn path(self) -> String {
        let mut parts = Vec::new();
        let mut n = self.id;
        while n != ROOT {
            parts.push(self.tree.node(n).name());
            n = self.tree.nodes[n as usize].parent;
        }
        parts.reverse();
        parts.join("/")
    }

    /// Providing origins of a file, lowest priority first. Empty for directories.
    pub fn providers(self) -> &'a [OriginId] {
        &self.tree.nodes[self.id as usize].providers
    }

    /// The origin whose copy of the file is used. `None` for directories.
    pub fn winner(self) -> Option<OriginId> {
        self.providers().last().copied()
    }
}

/// Conflict analysis of a [`FileTree`]: files provided by more than one origin.
#[derive(Clone, Copy)]
pub struct Conflicts<'a> {
    tree: &'a FileTree,
}

impl<'a> Conflicts<'a> {
    /// How many conflicted files the ignore patterns exclude.
    pub fn ignored_count(&self) -> usize {
        self.tree.ignored.len()
    }

    pub fn files(&self) -> impl Iterator<Item = NodeId> + 'a {
        let tree = self.tree;
        tree.files().filter(move |&n| tree.is_conflicted(n))
    }

    /// File and conflict counts for every origin (indexed by [`OriginId`]).
    pub fn summary(&self) -> Vec<OriginSummary> {
        let mut out = vec![OriginSummary::default(); self.tree.origin_list.len()];
        for (i, n) in self
            .tree
            .nodes
            .iter()
            .enumerate()
            .filter(|(_, n)| !n.is_dir)
        {
            let p = &n.providers;
            for &o in p.iter() {
                out[o as usize].files += 1;
            }
            if let Some((&winner, losers)) = p.split_last()
                && !losers.is_empty()
                && !self.tree.ignored.contains(&(i as NodeId))
            {
                out[winner as usize].winning += 1;
                for &l in losers {
                    out[l as usize].losing += 1;
                }
            }
        }
        out
    }

    /// Which origins `origin` overwrites and which overwrite it, by number of files.
    /// Only the direct relation is counted: in a file provided by A < B < C, C overwrites
    /// both A and B, and B overwrites A.
    pub fn of_origin(&self, origin: OriginId) -> OriginConflicts {
        let mut over: FxHashMap<OriginId, u32> = FxHashMap::default();
        let mut under: FxHashMap<OriginId, u32> = FxHashMap::default();
        for (_, n) in
            self.tree.nodes.iter().enumerate().filter(|(i, n)| {
                n.providers.len() > 1 && !self.tree.ignored.contains(&(*i as NodeId))
            })
        {
            let Some(pos) = n.providers.iter().position(|&o| o == origin) else {
                continue;
            };
            for &o in &n.providers[..pos] {
                *over.entry(o).or_default() += 1;
            }
            for &o in &n.providers[pos + 1..] {
                *under.entry(o).or_default() += 1;
            }
        }
        let sorted = |m: FxHashMap<OriginId, u32>| {
            let mut v: Vec<_> = m.into_iter().collect();
            v.sort_unstable();
            v
        };
        OriginConflicts {
            overwrites: sorted(over),
            overwritten_by: sorted(under),
        }
    }
}

/// The origins of a [`FileTree`], numbered from lowest to highest priority.
#[derive(Clone, Copy)]
pub struct Origins<'a> {
    tree: &'a FileTree,
}

impl<'a> Origins<'a> {
    /// Ids of all origins, lowest to highest priority.
    pub fn ids(&self) -> std::ops::Range<OriginId> {
        0..self.tree.origin_list.len() as OriginId
    }

    /// The name of an origin; panics on an id this tree did not hand out.
    pub fn name(&self, id: OriginId) -> &'a str {
        &self.tree.origin_list[id as usize].name
    }

    /// The origin with this name (mod names are unique ignoring case).
    pub fn by_name(&self, name: &str) -> Option<OriginId> {
        self.tree
            .origin_list
            .iter()
            .position(|o| o.name.eq_ignore_ascii_case(name))
            .map(|i| i as OriginId)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn write(path: &Path) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, b"x").unwrap();
    }

    fn files(list: &[&str]) -> Vec<Box<str>> {
        list.iter().map(|s| (*s).into()).collect()
    }

    #[test]
    fn higher_priority_wins_case_insensitively() {
        let tmp = std::env::temp_dir().join(format!("striptease-tree-{}", std::process::id()));
        let low = tmp.join("low");
        let high = tmp.join("high");
        write(&low.join("meta.ini"));
        write(&low.join("Textures/Sky.dds"));
        write(&low.join("only-low.esp"));
        write(&low.join("hidden.esp.mohidden"));
        write(&low.join("Текстуры.dds"));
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
        assert_eq!(stats.files_scanned, 4);
        let sky = tree.node(ROOT).lookup("TEXTURES\\sky.dds").unwrap();
        assert_eq!(tree.node(sky).winner(), Some(1));
        assert_eq!(tree.node(sky).path(), "textures/sky.DDS");
        assert_eq!(
            tree.conflicts().summary(),
            vec![
                OriginSummary {
                    files: 3,
                    winning: 0,
                    losing: 1
                },
                OriginSummary {
                    files: 1,
                    winning: 1,
                    losing: 0
                }
            ]
        );
        assert!(!tree.node(ROOT).lookup("meta.ini").is_some());
        assert!(!tree.node(ROOT).lookup("hidden.esp.mohidden").is_some());
        assert_eq!(tree.files().count(), 3);
        assert!(tree.node(ROOT).lookup("текстуры.DDS").is_some());
        fs::remove_dir_all(tmp).unwrap();
    }

    #[test]
    fn scan_records_directory_mtimes() {
        let tmp = std::env::temp_dir().join(format!("striptease-scan-{}", std::process::id()));
        write(&tmp.join("a/b/c.txt"));
        let r = scan_dir(&tmp);
        let mut dirs: Vec<&str> = r.dirs.iter().map(|(d, _)| &**d).collect();
        dirs.sort_unstable();
        assert_eq!(dirs, ["", "a", "a/b"]);
        assert!(r.dirs.iter().all(|(_, m)| *m > 0));
        let a = r.dirs.iter().find(|(d, _)| &**d == "a").unwrap().1;
        assert_eq!(dir_mtime(&tmp.join("a")), Some(a));
        assert!(scan_dir(&tmp.join("missing")).dirs.is_empty());
        assert!(!r.has_hidden);
        write(&tmp.join("a/b/d.txt.mohidden"));
        let r = scan_dir(&tmp);
        assert!(r.has_hidden);
        assert_eq!(r.files, ["a/b/c.txt".into()]);
        fs::remove_dir_all(tmp).unwrap();
    }

    #[test]
    fn children_are_sorted_dirs_first() {
        let a = files(&["b.esp", "Meshes/x.nif", "a.esp", "textures/t.dds"]);
        let tree = FileTree::from_files(
            &[OriginFiles {
                name: "a",
                files: &a,
            }],
            &[],
        );
        let names: Vec<&str> = tree
            .node(ROOT)
            .children()
            .iter()
            .map(|&n| tree.node(n).name())
            .collect();
        assert_eq!(names, ["Meshes", "textures", "a.esp", "b.esp"]);
        assert_eq!(tree.dir_count(), 3); // root, Meshes, textures
        let meshes = tree.node(ROOT).lookup("meshes").unwrap();
        assert!(tree.node(meshes).is_dir());
        assert_eq!(tree.node(meshes).parent(), Some(ROOT));
        assert_eq!(tree.node(meshes).winner(), None);
    }

    #[test]
    fn origin_conflicts_and_search() {
        let a = files(&["x.esp", "shared/one.dds", "shared/two.dds"]);
        let b = files(&["shared/one.dds"]);
        let c = files(&["SHARED/one.dds", "SHARED/two.dds"]);
        let tree = FileTree::from_files(
            &[
                OriginFiles {
                    name: "a",
                    files: &a,
                },
                OriginFiles {
                    name: "b",
                    files: &b,
                },
                OriginFiles {
                    name: "c",
                    files: &c,
                },
            ],
            &[],
        );
        assert_eq!(
            tree.conflicts().of_origin(1),
            OriginConflicts {
                overwrites: vec![(0, 1)],
                overwritten_by: vec![(2, 1)],
            }
        );
        assert_eq!(
            tree.conflicts().of_origin(2).overwrites,
            vec![(0, 2), (1, 1)]
        );
        assert_eq!(tree.conflicts().files().count(), 2);
        let hits: Vec<String> = tree
            .search("ONE", 10)
            .iter()
            .map(|&n| tree.node(n).path())
            .collect();
        assert_eq!(hits, ["SHARED/one.dds"]);
        assert_eq!(tree.search("Shared/t", 10).len(), 1);
        assert!(tree.search("", 10).is_empty());
    }

    #[test]
    fn ignored_conflicts_do_not_count() {
        let a: Vec<Box<str>> = vec![
            "readme.txt".into(),
            "textures/a.dds".into(),
            "fomod/info.xml".into(),
        ];
        let b = a.clone();
        let both = [
            OriginFiles {
                name: "a",
                files: &a,
            },
            OriginFiles {
                name: "b",
                files: &b,
            },
        ];
        let tree = FileTree::from_files(&both, &[]);
        assert_eq!(tree.conflicts().summary()[1].winning, 3);
        let tree = FileTree::from_files(&both, &["*.TXT".to_string(), "fomod/**".to_string()]);
        assert_eq!(tree.conflicts().ignored_count(), 2);
        let s = tree.conflicts().summary();
        assert_eq!((s[1].files, s[1].winning, s[0].losing), (3, 1, 1));
        assert_eq!(tree.conflicts().files().count(), 1);
        assert_eq!(tree.conflicts().of_origin(1).overwrites, vec![(0, 1)]);
    }

    #[test]
    fn glob_matching() {
        let p = IgnorePatterns::new(&["readme*", "meshes/*.nif", "textures/**/*.png"]);
        assert!(p.matches("readme - mod.txt", || unreachable!()));
        assert!(p.matches("x.nif", || "meshes/x.nif".into()));
        assert!(!p.matches("x.nif", || "meshes/sub/x.nif".into()));
        assert!(p.matches("a.png", || "textures/a.png".into()));
        assert!(p.matches("a.png", || "textures/x/y/a.png".into()));
        assert!(!p.matches("a.dds", || "textures/a.dds".into()));
    }
}

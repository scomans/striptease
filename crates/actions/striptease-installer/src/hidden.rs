//! What the user has hidden in a mod folder (`.mohidden`), so that installing over the mod
//! keeps it hidden.

use std::collections::HashSet;
use std::fs;
use std::path::Path;

use striptease_core::mod_folder::hidden::{HIDDEN_SUFFIX, visible_name};

/// Hidden files and folders of a mod by the paths they have when nothing is hidden, in
/// lower case.
#[derive(Default)]
pub(crate) struct HiddenPaths(HashSet<String>);

impl HiddenPaths {
    /// Reads a mod folder. Something that is there both hidden and visible counts as
    /// visible: the game loads it.
    pub(crate) fn of_mod(root: &Path) -> Self {
        let mut out = HashSet::new();
        let mut stack = vec![(root.to_path_buf(), String::new())];
        while let Some((dir, prefix)) = stack.pop() {
            let Ok(rd) = fs::read_dir(&dir) else { continue };
            let entries: Vec<_> = rd
                .flatten()
                .map(|e| (e.file_name().to_string_lossy().to_lowercase(), e))
                .collect();
            let names: HashSet<&str> = entries.iter().map(|(n, _)| n.as_str()).collect();
            for (name, e) in &entries {
                let visible = visible_name(name);
                if visible.is_some_and(|v| names.contains(v)) {
                    continue;
                }
                let path = format!("{prefix}{}", visible.unwrap_or(name));
                if e.file_type().is_ok_and(|t| t.is_dir()) {
                    stack.push((e.path(), format!("{path}/")));
                }
                if visible.is_some() {
                    out.insert(path);
                }
            }
        }
        Self(out)
    }

    /// Where a file of the archive goes: hidden if it or a folder it is in was hidden.
    pub(crate) fn apply(&self, dest: &str) -> String {
        let mut visible = String::new();
        let mut out = String::new();
        for part in dest.split('/') {
            if !out.is_empty() {
                visible.push('/');
                out.push('/');
            }
            visible.push_str(&part.to_lowercase());
            out.push_str(part);
            if self.0.contains(&visible) {
                out.push_str(HIDDEN_SUFFIX);
            }
        }
        out
    }
}

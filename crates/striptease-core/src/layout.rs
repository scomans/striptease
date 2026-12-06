//! Nested separators and mod groups (PLAN 4.10).
//!
//! `modlist.txt` stays a flat list. The structure lives in each separator's `meta.ini`,
//! in the format the MO2 plugin "MO2 Improved" uses, so both tools see the same tree and
//! MO2 without the plugin sees a normal flat list:
//!
//! ```ini
//! [Plugins]
//! MO2%20Improved\depth=1        ; nesting level, 0 = top
//! MO2%20Improved\last=Some Mod  ; optional last member of the block
//! MO2%20Improved\group=1        ; the separator is a mod group
//! ```
//!
//! [`Outline::build`] turns the flat list (display order = lowest priority first) into
//! a tree in one pass with a stack. A block ends at the next separator of the same or a
//! lower level, after its `last` member, or at the end of the list. A stored level is
//! clamped to at most parent level + 1. Groups only hold mods.

use std::fs;
use std::io;
use std::path::Path;

use crate::fsutil::write_atomic;
use crate::qtini::{IniEdit, QtIni};

const SECTION: &str = "Plugins";
const DEPTH: &str = "MO2%20Improved\\depth";
const LAST: &str = "MO2%20Improved\\last";
const GROUP: &str = "MO2%20Improved\\group";

/// Structure settings of one separator.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SepLayout {
    pub depth: u32,
    pub last: Option<String>,
    pub group: bool,
}

impl SepLayout {
    pub fn parse(meta_ini: &str) -> Self {
        let ini = QtIni::parse_filtered(meta_ini, |s, _| s == SECTION);
        Self {
            depth: ini
                .get(SECTION, DEPTH)
                .and_then(|v| v.trim().parse().ok())
                .unwrap_or(0),
            last: ini
                .get(SECTION, LAST)
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(str::to_string),
            group: ini
                .get(SECTION, GROUP)
                .is_some_and(|v| matches!(v.trim().to_lowercase().as_str(), "1" | "true")),
        }
    }

    /// Reads the layout from a separator folder (default if `meta.ini` is missing).
    pub fn read(sep_dir: &Path) -> Self {
        fs::read(sep_dir.join("meta.ini"))
            .map(|b| Self::parse(&String::from_utf8_lossy(&b)))
            .unwrap_or_default()
    }

    /// Writes the layout into the separator's `meta.ini`, keeping every other line.
    /// Default values remove their keys.
    pub fn write(&self, sep_dir: &Path) -> io::Result<()> {
        let path = sep_dir.join("meta.ini");
        let text = match fs::read(&path) {
            Ok(b) => String::from_utf8_lossy(&b).into_owned(),
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                fs::create_dir_all(sep_dir)?;
                String::new()
            }
            Err(e) => return Err(e),
        };
        let mut edit = IniEdit::new(&text);
        if self.depth > 0 {
            edit.set_raw(SECTION, DEPTH, &self.depth.to_string());
        } else {
            edit.remove(SECTION, DEPTH);
        }
        match &self.last {
            Some(l) => edit.set(SECTION, LAST, l),
            None => edit.remove(SECTION, LAST),
        };
        if self.group {
            edit.set_raw(SECTION, GROUP, "1");
        } else {
            edit.remove(SECTION, GROUP);
        }
        write_atomic(&path, edit.finish().as_bytes())
    }
}

/// Tree view of a flat mod list. All vectors are indexed like the list.
#[derive(Debug, Clone, Default)]
pub struct Outline {
    pub is_sep: Vec<bool>,
    pub is_group: Vec<bool>,
    /// Level of separators (clamped); for mods the level of their enclosing separator
    /// plus one, i.e. the indentation (0 = top level, outside every separator).
    pub level: Vec<u32>,
    /// Enclosing separator (`None` = top level).
    pub parent: Vec<Option<u32>>,
    /// One past the last item of a separator's block (`i + 1` for mods).
    pub block_end: Vec<u32>,
    /// The separator contains nested separators.
    pub has_sub: Vec<bool>,
}

impl Outline {
    /// Builds the outline. `layout(i)` is called for separators only.
    pub fn build(
        names: &[&str],
        is_sep: &[bool],
        mut layout: impl FnMut(usize) -> SepLayout,
    ) -> Self {
        let n = names.len();
        let index: std::collections::HashMap<&str, usize> =
            names.iter().enumerate().map(|(i, &nm)| (nm, i)).collect();
        let mut o = Outline {
            is_sep: is_sep.to_vec(),
            is_group: vec![false; n],
            level: vec![0; n],
            parent: vec![None; n],
            block_end: (1..=n as u32).collect(),
            has_sub: vec![false; n],
        };
        let mut depth = vec![0u32; n];
        // Stack of open separators with their explicit end (after `last`), if any.
        let mut stack: Vec<(usize, Option<usize>)> = Vec::new();
        for i in 0..n {
            // Close blocks whose explicit end was reached (and everything inside them).
            if let Some(pos) = stack
                .iter()
                .position(|&(_, end)| end.is_some_and(|e| e <= i))
            {
                for &(s, _) in &stack[pos..] {
                    o.block_end[s] = i as u32;
                }
                stack.truncate(pos);
            }
            if is_sep[i] {
                let l = layout(i);
                o.is_group[i] = l.group;
                // Groups hold only mods: a separator closes them.
                while let Some(&(top, _)) = stack.last() {
                    if !o.is_group[top] {
                        break;
                    }
                    o.block_end[top] = i as u32;
                    stack.pop();
                }
                let top_depth = stack.last().map(|&(s, _)| depth[s] as i64).unwrap_or(-1);
                let d = (l.depth as i64).min(top_depth + 1).max(0) as u32;
                while let Some(&(top, _)) = stack.last() {
                    if depth[top] < d {
                        break;
                    }
                    o.block_end[top] = i as u32;
                    stack.pop();
                }
                depth[i] = d;
                o.level[i] = d;
                if let Some(&(p, _)) = stack.last() {
                    o.parent[i] = Some(p as u32);
                    o.has_sub[p] = true;
                }
                let end = l
                    .last
                    .as_deref()
                    .and_then(|name| index.get(name).copied())
                    .filter(|&j| j > i)
                    .map(|j| j + 1);
                stack.push((i, end));
            } else if let Some(&(p, _)) = stack.last() {
                o.parent[i] = Some(p as u32);
                o.level[i] = depth[p] + 1;
            }
        }
        for (s, _) in stack {
            o.block_end[s] = n as u32;
        }
        o
    }

    pub fn len(&self) -> usize {
        self.is_sep.len()
    }

    pub fn is_empty(&self) -> bool {
        self.is_sep.is_empty()
    }

    /// The range an item moves with: a separator's whole block, or the item itself.
    pub fn block(&self, i: usize) -> std::ops::Range<usize> {
        i..self.block_end[i] as usize
    }

    /// The group an item belongs to (itself if it is a group).
    pub fn group_of(&self, i: usize) -> Option<usize> {
        if self.is_group[i] {
            return Some(i);
        }
        self.parent[i]
            .map(|p| p as usize)
            .filter(|&p| self.is_group[p])
    }

    /// Ancestors from the closest outwards.
    pub fn ancestors(&self, i: usize) -> impl Iterator<Item = usize> + '_ {
        std::iter::successors(self.parent[i].map(|p| p as usize), |&p| {
            self.parent[p].map(|q| q as usize)
        })
    }
}

/// Escapes a key for QSettings INI files (`/` becomes `\`, other special characters
/// `%XX`), as used for `[PluginPersistance]` entries.
pub fn qsettings_key(key: &str) -> String {
    let mut out = String::with_capacity(key.len());
    for c in key.chars() {
        match c {
            'a'..='z' | 'A'..='Z' | '0'..='9' | '-' | '_' | '.' => out.push(c),
            '/' => out.push('\\'),
            c if (c as u32) < 256 => out.push_str(&format!("%{:02X}", c as u32)),
            c => out.push_str(&format!("%U{:04X}", c as u32)),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn outline(items: &[(&str, Option<SepLayout>)]) -> Outline {
        let names: Vec<&str> = items.iter().map(|(n, _)| *n).collect();
        let is_sep: Vec<bool> = items.iter().map(|(_, l)| l.is_some()).collect();
        Outline::build(&names, &is_sep, |i| items[i].1.clone().unwrap_or_default())
    }

    fn sep(depth: u32) -> Option<SepLayout> {
        Some(SepLayout {
            depth,
            ..Default::default()
        })
    }

    #[test]
    fn nests_and_clamps_levels() {
        let o = outline(&[
            ("free", None),
            ("A", sep(0)),
            ("a1", None),
            ("B", sep(5)), // clamped to 1
            ("b1", None),
            ("C", sep(0)),
            ("c1", None),
        ]);
        assert_eq!(o.level, [0, 0, 1, 1, 2, 0, 1]);
        assert_eq!(o.parent[4], Some(3));
        assert_eq!(o.parent[3], Some(1));
        assert_eq!(o.block_end[1], 5);
        assert_eq!(o.block_end[3], 5);
        assert_eq!(o.block_end[5], 7);
        assert!(o.has_sub[1] && !o.has_sub[3]);
        assert_eq!(o.ancestors(4).collect::<Vec<_>>(), [3, 1]);
    }

    #[test]
    fn last_member_and_groups() {
        let o = outline(&[
            (
                "A",
                Some(SepLayout {
                    last: Some("a1".into()),
                    ..Default::default()
                }),
            ),
            ("a1", None),
            ("after", None),
            (
                "G",
                Some(SepLayout {
                    depth: 1,
                    group: true,
                    ..Default::default()
                }),
            ),
            ("g1", None),
            ("g2", None),
            ("S", sep(1)),
        ]);
        assert_eq!(o.block_end[0], 2);
        assert_eq!(o.parent[2], None);
        // The group was clamped to level 0 (no open parent) and closed by S.
        assert_eq!(o.level[3], 0);
        assert_eq!(o.block_end[3], 6);
        assert_eq!(o.group_of(5), Some(3));
        assert_eq!(o.level[6], 0);
    }

    #[test]
    fn meta_ini_round_trip() {
        let dir = std::env::temp_dir().join(format!("striptease-layout-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join("meta.ini"),
            "[General]\r\nmodid=0\r\n\r\n[installedFiles]\r\nsize=0\r\n",
        )
        .unwrap();
        let l = SepLayout {
            depth: 2,
            last: Some("Mod, with comma".into()),
            group: true,
        };
        l.write(&dir).unwrap();
        let text = fs::read_to_string(dir.join("meta.ini")).unwrap();
        assert!(text.starts_with("[General]\r\nmodid=0\r\n"));
        assert!(text.contains("MO2%20Improved\\depth=2\r\n"));
        assert_eq!(SepLayout::read(&dir), l);
        SepLayout::default().write(&dir).unwrap();
        assert_eq!(SepLayout::read(&dir), SepLayout::default());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn escapes_qsettings_keys() {
        assert_eq!(
            qsettings_key("MO2 Improved/collapsed/1.7.104.0"),
            "MO2%20Improved\\collapsed\\1.7.104.0"
        );
    }
}

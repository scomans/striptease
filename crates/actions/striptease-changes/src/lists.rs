//! Mod and plugin lists as `(name, active)` pairs: diffs between two states and the
//! merge used to restore an older one.
//!
//! Mod lists run from the lowest to the highest priority (like `modlist.txt` parsed),
//! plugin lists in load order. Mod names compare exactly (they are folder names), plugin
//! names case-insensitively (the game ignores case).

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    pub name: String,
    pub active: bool,
}

impl Item {
    pub fn new(name: impl Into<String>, active: bool) -> Self {
        Self {
            name: name.into(),
            active,
        }
    }
}

/// The lists a snapshot or backup holds; `None` when the source did not record one.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Lists {
    pub mods: Option<Vec<Item>>,
    pub plugins: Option<Vec<Item>>,
}

/// Rows of the new list shown on each side of a moved entry.
const AROUND: usize = 2;

/// A row of the new list near a moved entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    pub name: String,
    /// Index in the new list.
    pub index: u32,
    pub active: bool,
    /// Enclosing separators, like [`Moved::to_path`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<Vec<String>>,
}

/// An entry whose position relative to the others changed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Moved {
    pub name: String,
    /// Index in the old list.
    pub from: u32,
    /// Index in the new list.
    pub to: u32,
    /// The new list around `to`: the entry itself and up to two rows on each side.
    #[serde(default)]
    pub around: Vec<Row>,
    /// Enclosing separators at the old position, outermost first (empty = top level).
    /// `None` for lists without nesting (plugins).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_path: Option<Vec<String>>,
    /// Enclosing separators at the new position, like `from_path`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to_path: Option<Vec<String>>,
}

/// What changes from one list to another.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListDiff {
    /// Entries outside the longest common subsequence: the fewest moves that turn the old
    /// order into the new one.
    pub moved: Vec<Moved>,
    pub enabled: Vec<String>,
    pub disabled: Vec<String>,
    /// In the new list only.
    pub added: Vec<String>,
    /// In the old list only.
    pub removed: Vec<String>,
}

impl ListDiff {
    pub fn is_empty(&self) -> bool {
        self.moved.is_empty()
            && self.enabled.is_empty()
            && self.disabled.is_empty()
            && self.added.is_empty()
            && self.removed.is_empty()
    }

    /// Number of entries the diff touches.
    pub fn size(&self) -> usize {
        self.moved.len()
            + self.enabled.len()
            + self.disabled.len()
            + self.added.len()
            + self.removed.len()
    }

    /// Fills the moves' paths from the paths of every entry of the old and the new list
    /// (indexed like the lists).
    pub fn locate_moves(&mut self, old: &[Vec<String>], new: &[Vec<String>]) {
        for m in &mut self.moved {
            m.from_path = old.get(m.from as usize).cloned();
            m.to_path = new.get(m.to as usize).cloned();
            for row in &mut m.around {
                row.path = new.get(row.index as usize).cloned();
            }
        }
    }
}

/// Name comparison for a list kind.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Names {
    Exact,
    IgnoreCase,
}

impl Names {
    fn key(self, name: &str) -> String {
        match self {
            Names::Exact => name.to_string(),
            Names::IgnoreCase => name.to_lowercase(),
        }
    }
}

/// Diff from `old` to `new`.
pub fn diff(old: &[Item], new: &[Item], names: Names) -> ListDiff {
    let old_pos: HashMap<String, usize> = old
        .iter()
        .enumerate()
        .map(|(i, it)| (names.key(&it.name), i))
        .collect();
    let new_keys: HashSet<String> = new.iter().map(|it| names.key(&it.name)).collect();

    let mut out = ListDiff {
        removed: old
            .iter()
            .filter(|it| !new_keys.contains(&names.key(&it.name)))
            .map(|it| it.name.clone())
            .collect(),
        ..Default::default()
    };

    // Common entries in new order, with their old index.
    let common: Vec<(usize, usize)> = new
        .iter()
        .enumerate()
        .filter_map(|(j, it)| old_pos.get(&names.key(&it.name)).map(|&i| (j, i)))
        .collect();
    let keep = lis(&common.iter().map(|&(_, i)| i).collect::<Vec<_>>());
    let around = |j: usize| {
        (j.saturating_sub(AROUND)..new.len().min(j + AROUND + 1))
            .map(|n| Row {
                name: new[n].name.clone(),
                index: n as u32,
                active: new[n].active,
                path: None,
            })
            .collect()
    };
    for (k, &(j, i)) in common.iter().enumerate() {
        if !keep[k] {
            out.moved.push(Moved {
                name: new[j].name.clone(),
                from: i as u32,
                to: j as u32,
                around: around(j),
                from_path: None,
                to_path: None,
            });
        }
        match (old[i].active, new[j].active) {
            (false, true) => out.enabled.push(new[j].name.clone()),
            (true, false) => out.disabled.push(new[j].name.clone()),
            _ => {}
        }
    }
    for it in new {
        if !old_pos.contains_key(&names.key(&it.name)) {
            out.added.push(it.name.clone());
        }
    }
    out
}

/// Marks the members of one longest increasing subsequence of `values`.
fn lis(values: &[usize]) -> Vec<bool> {
    // Patience sorting with predecessor links: O(n log n).
    let mut tails: Vec<usize> = Vec::new(); // index into values
    let mut prev: Vec<Option<usize>> = vec![None; values.len()];
    for (i, &v) in values.iter().enumerate() {
        let at = tails.partition_point(|&t| values[t] < v);
        if at > 0 {
            prev[i] = Some(tails[at - 1]);
        }
        if at == tails.len() {
            tails.push(i);
        } else {
            tails[at] = i;
        }
    }
    let mut keep = vec![false; values.len()];
    let mut cur = tails.last().copied();
    while let Some(i) = cur {
        keep[i] = true;
        cur = prev[i];
    }
    keep
}

/// Restoring `saved` onto `current`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Restore {
    /// The list after restoring.
    pub target: Vec<Item>,
    /// Saved entries that are not installed any more (cannot be restored).
    pub missing: Vec<String>,
    /// Current entries the saved state did not know; they stay, behind their current
    /// predecessor.
    pub new: Vec<String>,
}

/// Merges a saved list into the current one: saved order and state for every entry that
/// still exists; entries added since keep their state and land behind the entry they
/// currently follow.
pub fn restore(current: &[Item], saved: &[Item], names: Names) -> Restore {
    let present: HashMap<String, &Item> =
        current.iter().map(|it| (names.key(&it.name), it)).collect();
    let mut seen: HashSet<String> = HashSet::new();
    let mut target: Vec<Item> = Vec::with_capacity(current.len());
    let mut missing = Vec::new();
    for it in saved {
        let k = names.key(&it.name);
        match present.get(&k) {
            Some(cur) if seen.insert(k) => target.push(Item::new(cur.name.clone(), it.active)),
            Some(_) => {}
            None => missing.push(it.name.clone()),
        }
    }
    // Insert new entries behind their nearest current predecessor that is placed.
    let mut pos: HashMap<String, usize> = HashMap::new();
    let mut new = Vec::new();
    let mut placed: Vec<Item> = Vec::with_capacity(current.len());
    // Walk the current list; keep an index of where each placed entry is in `out`.
    let saved_keys: HashSet<String> = target.iter().map(|it| names.key(&it.name)).collect();
    // Anchor of each new entry: the closest earlier current entry (saved or new).
    let mut anchors: Vec<(Option<String>, Item)> = Vec::new();
    let mut last: Option<String> = None;
    for it in current {
        let k = names.key(&it.name);
        if !saved_keys.contains(&k) {
            anchors.push((last.clone(), it.clone()));
            new.push(it.name.clone());
        }
        last = Some(k);
    }
    placed.extend(target);
    for (i, it) in placed.iter().enumerate() {
        pos.insert(names.key(&it.name), i);
    }
    for (anchor, item) in anchors {
        let at = anchor
            .and_then(|a| pos.get(&a).copied())
            .map_or(0, |p| p + 1);
        placed.insert(at, item);
        // Positions behind the insertion shift by one.
        for p in pos.values_mut() {
            if *p >= at {
                *p += 1;
            }
        }
        pos.insert(names.key(&placed[at].name), at);
    }
    Restore {
        target: placed,
        missing,
        new,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn items(spec: &str) -> Vec<Item> {
        spec.split_whitespace()
            .map(|s| match s.strip_prefix('-') {
                Some(n) => Item::new(n, false),
                None => Item::new(s, true),
            })
            .collect()
    }

    fn row(name: &str, index: u32, active: bool) -> Row {
        Row {
            name: name.into(),
            index,
            active,
            path: None,
        }
    }

    #[test]
    fn diff_reports_minimal_moves_and_states() {
        let old = items("A B C D E");
        let new = items("A C D B -E F");
        let d = diff(&old, &new, Names::Exact);
        assert_eq!(
            d.moved,
            vec![Moved {
                name: "B".into(),
                from: 1,
                to: 3,
                around: vec![
                    row("C", 1, true),
                    row("D", 2, true),
                    row("B", 3, true),
                    row("E", 4, false),
                    row("F", 5, true),
                ],
                from_path: None,
                to_path: None,
            }]
        );
        let mut located = d.clone();
        let path = |p: &str| p.split_whitespace().map(str::to_string).collect::<Vec<_>>();
        located.locate_moves(
            &[vec![], path("Old"), vec![], vec![], vec![]],
            &[vec![], vec![], path("New"), path("New Sub"), vec![]],
        );
        assert_eq!(located.moved[0].from_path, Some(path("Old")));
        assert_eq!(located.moved[0].to_path, Some(path("New Sub")));
        assert_eq!(located.moved[0].around[1].path, Some(path("New")));
        assert_eq!(d.disabled, ["E"]);
        assert_eq!(d.added, ["F"]);
        assert!(d.removed.is_empty());
        assert_eq!(d.size(), 3);
        assert!(diff(&old, &old, Names::Exact).is_empty());
    }

    #[test]
    fn rows_around_a_move_end_with_the_list() {
        let around = |old: &str, new: &str| -> Vec<String> {
            let d = diff(&items(old), &items(new), Names::Exact);
            assert_eq!(d.moved.len(), 1);
            d.moved[0].around.iter().map(|r| r.name.clone()).collect()
        };
        assert_eq!(around("A B C X", "X A B C"), ["X", "A", "B"]);
        assert_eq!(around("X A B C", "A B C X"), ["B", "C", "X"]);
        assert_eq!(around("A X B C D", "A B C X D"), ["B", "C", "X", "D"]);
    }

    #[test]
    fn plugin_names_ignore_case() {
        let d = diff(
            &items("Skyrim.esm a.esp"),
            &items("skyrim.esm A.ESP"),
            Names::IgnoreCase,
        );
        assert!(d.is_empty());
    }

    #[test]
    fn restore_keeps_new_entries_behind_their_neighbour() {
        let saved = items("A -B C Gone D");
        let current = items("D A New1 B C New2");
        let r = restore(&current, &saved, Names::Exact);
        let names: Vec<_> = r.target.iter().map(|i| i.name.as_str()).collect();
        assert_eq!(names, ["A", "New1", "B", "C", "New2", "D"]);
        assert!(!r.target[2].active, "saved state wins");
        assert_eq!(r.missing, ["Gone"]);
        assert_eq!(r.new, ["New1", "New2"]);
        // A new entry at the very top stays first.
        let r = restore(&items("X A B"), &items("B A"), Names::Exact);
        let names: Vec<_> = r.target.iter().map(|i| i.name.as_str()).collect();
        assert_eq!(names, ["X", "B", "A"]);
    }
}

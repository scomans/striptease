//! What is remembered of an installed collection: which mod belongs to which entry of the
//! manifest and everything the collection has set. Resuming, updating and removing start
//! from here.

use std::collections::{BTreeMap, HashSet};

use serde::{Deserialize, Serialize};

use crate::ini::Applied;
use crate::update::{Action, Change, Local};

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Progress {
    #[default]
    Pending,
    Done,
    /// Needs the user; tried again with every run.
    Open,
    /// Left out by the user.
    Skipped,
}

/// An entry of the manifest, at the same position as there.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Entry {
    pub progress: Progress,
    /// Folder of its mod; empty while it has none. An entry that waits for a new file keeps
    /// the mod it had.
    pub mod_name: String,
    /// How the mod was installed. If it says something else now, the user changed the mod.
    pub setup: String,
    /// The mod was there before: the user said that it is this one. It is not the collection's
    /// to remove.
    pub own: bool,
    /// Why it is open, or what to know about the installed mod.
    pub note: String,
}

impl Entry {
    pub fn is_installed(&self) -> bool {
        !self.mod_name.is_empty()
    }

    /// `setup`: how the mod is installed now, `None` if it is gone.
    pub fn local(&self, setup: Option<&str>) -> Local {
        match (self.progress, setup) {
            (Progress::Skipped, _) => Local::Removed,
            _ if !self.is_installed() => Local::Missing,
            (_, None) => Local::Removed,
            _ if self.own => Local::Own,
            (_, Some(s)) if s == self.setup => Local::Untouched,
            _ => Local::Changed,
        }
    }
}

/// What could not be taken over as the curator has it.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Report {
    /// Order rules that contradict others: (loads first, loads later).
    pub dropped_rules: Vec<(String, String)>,
    /// Order rules for mods that are not in the collection.
    pub unresolved_rules: usize,
    /// Mods with the same files and no rule which of them wins.
    pub undecided: Vec<(String, String)>,
    /// Plugins whose LOOT rule was left out, with the reason.
    pub loot: Vec<(String, String)>,
    pub other: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct State {
    pub slug: String,
    pub name: String,
    pub author: String,
    /// Nexus game domain.
    pub game: String,
    pub revision: i64,
    pub profile: String,
    pub entries: Vec<Entry>,
    /// Mods whose folder is new or replaced and which are not in the mod lists that way yet.
    pub stale: Vec<String>,
    /// Mods that are no longer in the collection and still have to go to the trash.
    pub dropped: Vec<String>,
    /// Everything that can be installed is, and the order is set.
    pub finished: bool,
    /// The collection's mods as it ordered them last.
    pub order: Vec<String>,
    /// Moves of the user to keep: (before, after).
    pub user_order: Vec<(String, String)>,
    pub plugin_order: Vec<String>,
    pub user_plugin_order: Vec<(String, String)>,
    /// Files hidden so that another mod provides them: (mod, path).
    pub hidden: Vec<(String, String)>,
    /// Per INI file.
    pub ini: BTreeMap<String, Vec<Applied>>,
    pub report: Report,
}

impl State {
    /// Moves on to a new revision with `entries` entries. `declined` has the keys of changes the
    /// user does not want. Mods to remove are in `dropped` then.
    pub fn advance(
        &mut self,
        revision: i64,
        entries: usize,
        changes: &[Change],
        declined: &HashSet<String>,
    ) {
        let mut next = vec![Entry::default(); entries];
        for c in changes {
            let wanted = !declined.contains(&c.key());
            let old = c.old.map(|o| self.entries[o].clone()).unwrap_or_default();
            let Some(n) = c.new else {
                if wanted {
                    self.dropped.push(old.mod_name);
                }
                continue;
            };
            next[n] = match c.action {
                Action::Install if !wanted => Entry {
                    progress: Progress::Skipped,
                    ..Default::default()
                },
                Action::Install => Entry::default(),
                Action::Replace | Action::Reinstall | Action::Conflict if wanted => Entry {
                    progress: Progress::Pending,
                    note: String::new(),
                    ..old
                },
                _ => old,
            };
        }
        self.entries = next;
        self.revision = revision;
        self.finished = false;
    }

    /// Follows a mod to its new name.
    pub fn rename_mod(&mut self, from: &str, to: &str) -> bool {
        let pairs = self.user_order.iter_mut().flat_map(|(a, b)| [a, b]);
        let names = self
            .entries
            .iter_mut()
            .map(|e| &mut e.mod_name)
            .chain(&mut self.stale)
            .chain(&mut self.dropped)
            .chain(&mut self.order)
            .chain(self.hidden.iter_mut().map(|(m, _)| m))
            .chain(pairs);
        let mut changed = false;
        for n in names.filter(|n| *n == from) {
            *n = to.to_string();
            changed = true;
        }
        changed
    }

    /// The mods that go when the collection is removed.
    pub fn removable(&self) -> Vec<String> {
        self.entries
            .iter()
            .filter(|e| e.is_installed() && !e.own)
            .map(|e| &e.mod_name)
            .chain(&self.dropped)
            .cloned()
            .collect()
    }

    pub fn mods(&self) -> impl Iterator<Item = &str> {
        self.entries
            .iter()
            .map(|e| e.mod_name.as_str())
            .filter(|n| !n.is_empty())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn done(name: &str) -> Entry {
        Entry {
            progress: Progress::Done,
            mod_name: name.into(),
            setup: "s".into(),
            ..Default::default()
        }
    }

    #[test]
    fn tells_what_became_of_a_mod() {
        let e = done("A");
        assert_eq!(e.local(Some("s")), Local::Untouched);
        assert_eq!(e.local(Some("t")), Local::Changed);
        assert_eq!(e.local(None), Local::Removed);
        let own = Entry {
            own: true,
            ..done("A")
        };
        assert_eq!(own.local(Some("s")), Local::Own);
        assert_eq!(own.local(None), Local::Removed);
        assert_eq!(Entry::default().local(None), Local::Missing);
        let skipped = Entry {
            progress: Progress::Skipped,
            ..Default::default()
        };
        assert_eq!(skipped.local(None), Local::Removed);
    }

    #[test]
    fn advances_with_the_users_decisions() {
        let mut s = State {
            entries: vec![
                done("Same"),
                done("Newer"),
                done("Mine"),
                done("Gone"),
                done("Kept"),
            ],
            finished: true,
            ..Default::default()
        };
        let c = |action, old, new| Change { action, old, new };
        let changes = [
            c(Action::Keep, Some(0), Some(0)),
            c(Action::Replace, Some(1), Some(1)),
            c(Action::Conflict, Some(2), Some(2)),
            c(Action::Install, None, Some(3)),
            c(Action::Install, None, Some(4)),
            c(Action::Remove, Some(3), None),
            c(Action::Remove, Some(4), None),
        ];
        let declined = [2, 4, 6].map(|i: usize| changes[i].key()).into();
        s.advance(2, 5, &changes, &declined);
        assert_eq!(s.dropped, ["Gone"]);
        s.entries[2].own = true;
        assert_eq!(s.removable(), ["Same", "Newer", "Gone"]);
        let got: Vec<_> = s
            .entries
            .iter()
            .map(|e| (e.progress, e.mod_name.as_str()))
            .collect();
        assert_eq!(
            got,
            [
                (Progress::Done, "Same"),
                (Progress::Pending, "Newer"),
                (Progress::Done, "Mine"),
                (Progress::Pending, ""),
                (Progress::Skipped, ""),
            ]
        );
        assert!(!s.finished);
    }

    #[test]
    fn follows_renamed_mods() {
        let mut s = State {
            entries: vec![done("A")],
            order: vec!["A".into()],
            hidden: vec![("A".into(), "x.dds".into())],
            ..Default::default()
        };
        assert!(s.rename_mod("A", "B"));
        assert_eq!((s.order[0].as_str(), s.hidden[0].0.as_str()), ("B", "B"));
        assert!(!s.rename_mod("A", "C"));
    }
}

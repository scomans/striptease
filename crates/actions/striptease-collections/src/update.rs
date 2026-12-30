//! What a new revision of an installed collection changes: a three-way comparison of the
//! installed revision, the new one and what the user has done to the mods since.

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};

use crate::manifest::{Manifest, Member, SourceKind};

/// What has become of an installed member since the collection installed it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Local {
    /// As the collection installed it.
    Untouched,
    /// Another file or other installer choices.
    Changed,
    /// The mod is gone.
    Removed,
    /// The user's own mod, which stands in for the collection's.
    Own,
    /// Never installed: left out, or it did not work.
    Missing,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Action {
    /// New in the collection.
    Install,
    /// Another file.
    Replace,
    /// The same file, installed another way: nothing to download.
    Reinstall,
    /// No longer in the collection. Only a proposal: the user decides.
    Remove,
    Keep,
    /// Changed by the user and by the collection. The user decides.
    Conflict,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Change {
    pub action: Action,
    /// Position in the installed revision.
    pub old: Option<usize>,
    /// Position in the new revision.
    pub new: Option<usize>,
}

impl Change {
    /// Names the change between showing it and carrying it out: if the user has changed the
    /// mod meanwhile, it is another change.
    pub fn key(&self) -> String {
        let at = |i: Option<usize>| i.map_or("-".to_string(), |i| i.to_string());
        format!("{:?}:{}:{}", self.action, at(self.old), at(self.new))
    }
}

/// What the collection's own archive holds for a member. The manifest does not show when only
/// that changes: it has neither the content of a bundled mod nor that of a patch.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Content {
    pub bundled: String,
    pub patches: String,
}

/// A revision: its manifest and per member what its archive holds.
#[derive(Clone, Copy)]
pub struct Revision<'a> {
    pub manifest: &'a Manifest,
    pub contents: &'a [Content],
}

/// Pairs the members of two revisions. A collection can have several files of one mod page,
/// so the page alone does not identify a member: the same file comes first, then the same
/// file name on the same page, then the page if only one member is left on each side.
fn pairs(old: &[Member], new: &[Member]) -> HashMap<usize, usize> {
    let page = |m: &Member| {
        let nexus = m.source.kind == SourceKind::Nexus;
        (nexus, if nexus { m.source.mod_id } else { 0 })
    };
    let title = |m: &Member| -> String {
        let s = &m.source;
        if s.kind == SourceKind::Nexus && !s.logical_filename.is_empty() {
            s.logical_filename.clone()
        } else {
            m.name.clone()
        }
    };
    let titles_old: Vec<String> = old.iter().map(title).collect();
    let titles_new: Vec<String> = new.iter().map(title).collect();
    let mut out: HashMap<usize, usize> = HashMap::new();
    let mut taken: HashSet<usize> = HashSet::new();

    // The same file; of a file installed twice, the one set up the same way first.
    for exact in [true, false] {
        for (o, a) in old.iter().enumerate() {
            if out.contains_key(&o) {
                continue;
            }
            let hit = new.iter().enumerate().position(|(n, b)| {
                !taken.contains(&n) && a.same_file(b) && (!exact || a.same_setup(b))
            });
            if let Some(n) = hit {
                out.insert(o, n);
                taken.insert(n);
            }
        }
    }
    for by_title in [true, false] {
        let key = |m: &Member, t: &str| {
            let t = if by_title { t } else { "" };
            (page(m), t.to_string())
        };
        // Per key, the members left on each side.
        let mut left: HashMap<_, [Vec<usize>; 2]> = HashMap::new();
        for (o, m) in old.iter().enumerate().filter(|(o, _)| !out.contains_key(o)) {
            left.entry(key(m, &titles_old[o])).or_default()[0].push(o);
        }
        for (n, m) in new.iter().enumerate().filter(|(n, _)| !taken.contains(n)) {
            left.entry(key(m, &titles_new[n])).or_default()[1].push(n);
        }
        for (((nexus, _), _), [os, ns]) in left {
            // Without a page, only the name says that two members belong together.
            if let ([o], [n]) = (&os[..], &ns[..])
                && (by_title || nexus)
            {
                out.insert(*o, *n);
                taken.insert(*n);
            }
        }
    }
    out
}

/// The changes from `old` to `new`, in the new revision's order, removals last. `local` has
/// the state of every member of `old`.
pub fn compare(before: Revision<'_>, after: Revision<'_>, local: &[Local]) -> Vec<Change> {
    let (old, new) = (before.manifest, after.manifest);
    let pairs = pairs(&old.mods, &new.mods);
    let back: HashMap<usize, usize> = pairs.iter().map(|(&o, &n)| (n, o)).collect();
    let mut out: Vec<Change> = (0..new.mods.len())
        .map(|n| {
            let Some(&o) = back.get(&n) else {
                return Change {
                    action: Action::Install,
                    old: None,
                    new: Some(n),
                };
            };
            let (a, b) = (&old.mods[o], &new.mods[n]);
            let (had, has) = (&before.contents[o], &after.contents[n]);
            let change = if !a.same_file(b) || had.bundled != has.bundled {
                Some(Action::Replace)
            } else if !a.same_setup(b) || had.patches != has.patches {
                Some(Action::Reinstall)
            } else {
                None
            };
            let action = match (local[o], change) {
                (Local::Missing, _) => Action::Install,
                // The user removed it on purpose.
                (Local::Removed, _) | (_, None) => Action::Keep,
                (Local::Changed | Local::Own, Some(_)) => Action::Conflict,
                (Local::Untouched, Some(c)) => c,
            };
            Change {
                action,
                old: Some(o),
                new: Some(n),
            }
        })
        .collect();
    out.extend(
        (0..old.mods.len())
            .filter(|o| !pairs.contains_key(o))
            .filter(|&o| matches!(local[o], Local::Untouched | Local::Changed))
            .map(|o| Change {
                action: Action::Remove,
                old: Some(o),
                new: None,
            }),
    );
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::manifest::Source;

    fn m(name: &str, mod_id: i64, file_id: i64) -> Member {
        Member {
            name: name.into(),
            source: Source {
                kind: SourceKind::Nexus,
                mod_id,
                file_id,
                logical_filename: name.into(),
                ..Default::default()
            },
            ..Default::default()
        }
    }

    fn set(mods: Vec<Member>) -> Manifest {
        Manifest {
            mods,
            ..Default::default()
        }
    }

    fn actions(
        old: Vec<Member>,
        new: Vec<Member>,
        local: &[Local],
    ) -> Vec<(Action, Option<usize>)> {
        let contents = vec![Content::default(); old.len().max(new.len())];
        let revision = |manifest| Revision {
            manifest,
            contents: &contents,
        };
        compare(revision(&set(old)), revision(&set(new)), local)
            .into_iter()
            .map(|c| (c.action, c.old))
            .collect()
    }

    #[test]
    fn compares_revisions() {
        use Local::Untouched;
        let mut other_choices = m("Setup", 4, 40);
        other_choices.choices = serde_json::json!({ "type": "fomod" });
        let got = actions(
            vec![
                m("Same", 1, 10),
                m("New file", 2, 20),
                m("Gone", 3, 30),
                m("Setup", 4, 40),
            ],
            vec![
                other_choices,
                m("New file v2", 2, 21),
                m("Same", 1, 10),
                m("Added", 5, 50),
            ],
            &[Untouched; 4],
        );
        assert_eq!(
            got,
            [
                (Action::Reinstall, Some(3)),
                (Action::Replace, Some(1)),
                (Action::Keep, Some(0)),
                (Action::Install, None),
                (Action::Remove, Some(2)),
            ]
        );
    }

    #[test]
    fn notices_what_only_the_archive_shows() {
        let all = set(vec![
            m("Patched", 1, 10),
            m("Bundled", 2, 20),
            m("Same", 3, 30),
        ]);
        let old = vec![Content::default(); 3];
        let mut new = old.clone();
        new[0].patches = "other".into();
        new[1].bundled = "other".into();
        let revision = |contents| Revision {
            manifest: &all,
            contents,
        };
        let got: Vec<Action> = compare(revision(&old), revision(&new), &[Local::Untouched; 3])
            .iter()
            .map(|c| c.action)
            .collect();
        assert_eq!(got, [Action::Reinstall, Action::Replace, Action::Keep]);
    }

    #[test]
    fn asks_before_it_replaces_the_users_own_mod() {
        let got = actions(
            vec![m("A", 1, 10), m("B", 2, 20), m("C", 3, 30)],
            vec![m("A", 1, 11), m("B", 2, 20)],
            &[Local::Own; 3],
        );
        assert_eq!(got, [(Action::Conflict, Some(0)), (Action::Keep, Some(1))]);
    }

    #[test]
    fn tells_files_of_one_page_apart() {
        use Local::Untouched;
        let got = actions(
            vec![m("Main", 1, 10), m("Patch", 1, 11)],
            vec![m("Patch", 1, 13), m("Main", 1, 12), m("Extra", 1, 14)],
            &[Untouched; 2],
        );
        assert_eq!(
            got,
            [
                (Action::Replace, Some(1)),
                (Action::Replace, Some(0)),
                (Action::Install, None),
            ]
        );
    }

    #[test]
    fn respects_what_the_user_did() {
        let old = || {
            vec![
                m("A", 1, 10),
                m("B", 2, 20),
                m("C", 3, 30),
                m("D", 4, 40),
                m("E", 5, 50),
            ]
        };
        let new = vec![m("A", 1, 11), m("B", 2, 20), m("C", 3, 31), m("D", 4, 40)];
        let local = [
            Local::Changed,
            Local::Changed,
            Local::Removed,
            Local::Missing,
            Local::Removed,
        ];
        let got: Vec<Action> = actions(old(), new, &local)
            .into_iter()
            .map(|c| c.0)
            .collect();
        assert_eq!(
            got,
            [
                Action::Conflict,
                Action::Keep,
                Action::Keep,
                Action::Install
            ]
        );
    }
}

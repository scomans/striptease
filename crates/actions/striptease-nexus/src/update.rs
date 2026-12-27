//! Deterministic part of an update (PLAN 4.6.9): which Nexus file replaces the installed
//! one, what the changelog says since the installed version, and warning signs. The AI
//! (or the user) decides from this; nothing here downloads or installs.

use std::cmp::Ordering;
use std::collections::{BTreeMap, HashSet};

use serde::Serialize;
use striptease_core::version;

use crate::api::{FileInfo, FileList, category};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Via {
    /// The author linked the installed file to this one ("file updates" on Nexus).
    Chain,
    /// Same kind of file with a similar name, uploaded later.
    NameMatch,
    /// The only current main file (the installed one is old, archived or unknown).
    SingleMain,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Candidate {
    pub file: FileInfo,
    pub via: Via,
    /// 0..1
    pub confidence: f32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Risk {
    Low,
    Medium,
    High,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Hints {
    /// Mentions of new games, clean saves, not save-safe.
    pub savegame: bool,
    /// Mentions of new requirements or dependencies.
    pub requirements: bool,
    /// Mentions SKSE, the Address Library, DLLs.
    pub skse: bool,
    /// Game versions named in the changelog (`1.6.1170`).
    pub game_versions: Vec<String>,
    /// The lines that triggered the flags above.
    pub lines: Vec<String>,
}

/// Follows the author's "file updates" links from `from` to the newest file.
pub fn follow_chain(files: &FileList, from: i64) -> Option<i64> {
    let mut cur = from;
    let mut seen = HashSet::from([from]);
    loop {
        let next = files
            .file_updates
            .iter()
            .filter(|u| u.old_file_id == cur && !seen.contains(&u.new_file_id))
            .max_by_key(|u| u.uploaded_timestamp)
            .map(|u| u.new_file_id);
        match next {
            Some(n) => {
                seen.insert(n);
                cur = n;
            }
            None => return (cur != from).then_some(cur),
        }
    }
}

fn name_tokens(name: &str) -> HashSet<String> {
    let lower = name.to_lowercase();
    let stem = lower
        .rsplit_once('.')
        .filter(|(_, ext)| matches!(*ext, "7z" | "zip" | "rar"))
        .map_or(lower.as_str(), |(s, _)| s);
    stem.split(|c: char| !c.is_alphanumeric())
        .filter(|t| !t.is_empty())
        // Version numbers, Nexus ids and timestamps say nothing about which file it is.
        .filter(|t| !t.chars().all(|c| c.is_ascii_digit()))
        .filter(|t| !(t.starts_with('v') && t[1..].chars().all(|c| c.is_ascii_digit())))
        .map(str::to_string)
        .collect()
}

/// Similarity of two file titles (Jaccard over words, numbers left out).
pub fn name_similarity(a: &str, b: &str) -> f32 {
    let (x, y) = (name_tokens(a), name_tokens(b));
    if x.is_empty() && y.is_empty() {
        return 1.0;
    }
    let inter = x.intersection(&y).count() as f32;
    let union = x.union(&y).count() as f32;
    if union == 0.0 { 0.0 } else { inter / union }
}

/// Candidates for replacing the installed files, best first. Empty when the installed
/// file is current and nothing newer of its kind exists.
pub fn candidates(files: &FileList, installed: &[i64], mod_version: &str) -> Vec<Candidate> {
    let by_id = |id: i64| files.files.iter().find(|f| f.file_id == id);
    let mut out: Vec<Candidate> = Vec::new();
    let push = |out: &mut Vec<Candidate>, f: &FileInfo, via: Via, c: f32| {
        if let Some(e) = out.iter_mut().find(|x| x.file.file_id == f.file_id) {
            if c > e.confidence {
                e.confidence = c;
                e.via = via;
            }
        } else {
            out.push(Candidate {
                file: f.clone(),
                via,
                confidence: c,
            });
        }
    };
    let current: Vec<&FileInfo> = files.files.iter().filter(|f| f.is_current()).collect();
    for &id in installed {
        if let Some(next) = follow_chain(files, id)
            && let Some(f) = by_id(next)
            && f.is_current()
        {
            push(&mut out, f, Via::Chain, 0.95);
            continue;
        }
        let old = by_id(id);
        let still_current = old.is_some_and(FileInfo::is_current);
        let kind = old.map_or(category::MAIN, |f| match f.category_id {
            category::OLD_VERSION | category::ARCHIVED | category::DELETED => category::MAIN,
            c => c,
        });
        let uploaded = old.map_or(0, |f| f.uploaded_timestamp);
        let old_version = old.map_or(mod_version, |f| f.version.as_str());
        for f in current
            .iter()
            .filter(|f| f.category_id == kind && f.file_id != id)
        {
            let sim = old.map_or(0.0, |o| name_similarity(&o.name, &f.name));
            let newer = f.uploaded_timestamp > uploaded
                && (old_version.is_empty() || version::is_newer(&f.version, old_version));
            if sim >= 0.5 && (newer || !still_current) {
                push(&mut out, f, Via::NameMatch, 0.5 + 0.4 * sim);
            }
        }
        if !still_current {
            let mains: Vec<&&FileInfo> = current
                .iter()
                .filter(|f| f.category_id == category::MAIN)
                .collect();
            if mains.len() == 1 {
                push(&mut out, mains[0], Via::SingleMain, 0.7);
            }
        }
    }
    out.sort_by(|a, b| {
        b.confidence
            .partial_cmp(&a.confidence)
            .unwrap_or(Ordering::Equal)
            .then(b.file.uploaded_timestamp.cmp(&a.file.uploaded_timestamp))
    });
    out
}

/// Changelog entries newer than `from` up to `to` (inclusive), oldest first. Without a
/// usable `from`, only the newest entry.
pub fn changelog_between(
    log: &BTreeMap<String, Vec<String>>,
    from: &str,
    to: &str,
) -> Vec<(String, Vec<String>)> {
    let mut entries: Vec<(&String, &Vec<String>)> = log.iter().collect();
    entries.sort_by(|a, b| version::compare(a.0, b.0).unwrap_or_else(|| a.0.cmp(b.0)));
    let keep = |v: &str| {
        let after = version::compare(v, from).is_some_and(|o| o == Ordering::Greater);
        let upto =
            to.trim().is_empty() || version::compare(v, to).is_none_or(|o| o != Ordering::Greater);
        after && upto
    };
    if version::compare(from, from).is_none() {
        return entries
            .last()
            .map(|(v, l)| vec![((*v).clone(), (*l).clone())])
            .unwrap_or_default();
    }
    entries
        .into_iter()
        .filter(|(v, _)| keep(v))
        .map(|(v, l)| (v.clone(), l.clone()))
        .collect()
}

const SAVE_WORDS: &[&str] = &[
    "new game",
    "new save",
    "clean save",
    "not save safe",
    "not save-safe",
    "not safe to update",
    "savegame",
    "save game",
    "start a new",
    "requires a new",
];
const REQUIRE_WORDS: &[&str] = &[
    "requires",
    "require ",
    "requirement",
    "dependency",
    "dependencies",
    "now needs",
    "depends on",
];
const SKSE_WORDS: &[&str] = &["skse", "address library", "commonlib", ".dll", " dll"];

/// Game version numbers in a text (`1.5.97`, `1.6.1170`, `1.7.x`).
fn game_versions(line: &str) -> Vec<String> {
    line.split(|c: char| !(c.is_ascii_digit() || c == '.'))
        .map(|t| t.trim_matches('.'))
        .filter(|t| {
            let p: Vec<&str> = t.split('.').collect();
            p.len() >= 3
                && p[0] == "1"
                && matches!(p[1], "5" | "6" | "7" | "4")
                && p[2].len() >= 2
                && p.iter()
                    .all(|x| !x.is_empty() && x.chars().all(|c| c.is_ascii_digit()))
        })
        .map(str::to_string)
        .collect()
}

pub fn hints(entries: &[(String, Vec<String>)]) -> Hints {
    let mut h = Hints::default();
    for (_, lines) in entries {
        for line in lines {
            let l = line.to_lowercase();
            let mut hit = false;
            if SAVE_WORDS.iter().any(|w| l.contains(w)) {
                h.savegame = true;
                hit = true;
            }
            if REQUIRE_WORDS.iter().any(|w| l.contains(w)) {
                h.requirements = true;
                hit = true;
            }
            if SKSE_WORDS.iter().any(|w| l.contains(w)) {
                h.skse = true;
                hit = true;
            }
            for v in game_versions(&l) {
                if !h.game_versions.contains(&v) {
                    h.game_versions.push(v);
                }
                hit = true;
            }
            if hit && h.lines.len() < 12 {
                h.lines.push(line.chars().take(300).collect());
            }
        }
    }
    h
}

fn major(v: &str) -> Option<u64> {
    version::plain(v)
        .trim_start_matches(['v', 'V'])
        .split(|c: char| !c.is_ascii_digit())
        .next()?
        .parse()
        .ok()
}

/// Risk of an update for grouping the plan.
pub fn risk(
    hints: &Hints,
    from: &str,
    to: &str,
    has_skse_dlls: bool,
    fomod: bool,
    confidence: f32,
) -> Risk {
    if hints.savegame || hints.requirements {
        return Risk::High;
    }
    let major_bump = matches!((major(from), major(to)), (Some(a), Some(b)) if b > a);
    if major_bump || has_skse_dlls || hints.skse || fomod || confidence < 0.8 {
        return Risk::Medium;
    }
    Risk::Low
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::FileUpdate;

    fn file(id: i64, name: &str, version: &str, cat: u32, ts: i64) -> FileInfo {
        FileInfo {
            file_id: id,
            name: name.into(),
            version: version.into(),
            category_id: cat,
            uploaded_timestamp: ts,
            ..Default::default()
        }
    }

    fn upd(a: i64, b: i64, ts: i64) -> FileUpdate {
        FileUpdate {
            old_file_id: a,
            new_file_id: b,
            uploaded_timestamp: ts,
            ..Default::default()
        }
    }

    #[test]
    fn follows_the_authors_chain() {
        let files = FileList {
            files: vec![
                file(1, "Main", "1.0", category::OLD_VERSION, 1),
                file(2, "Main", "1.1", category::OLD_VERSION, 2),
                file(3, "Main", "1.2", category::MAIN, 3),
                file(9, "Patch for X", "1.0", category::OPTIONAL, 3),
            ],
            file_updates: vec![upd(1, 2, 2), upd(2, 3, 3), upd(3, 2, 1)],
        };
        assert_eq!(follow_chain(&files, 1), Some(3));
        assert_eq!(follow_chain(&files, 9), None);
        let c = candidates(&files, &[1], "1.0");
        assert_eq!(c[0].file.file_id, 3);
        assert_eq!(c[0].via, Via::Chain);
    }

    #[test]
    fn falls_back_to_names_and_single_main() {
        let files = FileList {
            files: vec![
                file(1, "Cool Mod SE 1.0", "1.0", category::OLD_VERSION, 1),
                file(4, "Cool Mod SE 2.0", "2.0", category::MAIN, 5),
                file(5, "Cool Mod - Optional ESL", "2.0", category::OPTIONAL, 5),
            ],
            file_updates: vec![],
        };
        let c = candidates(&files, &[1], "1.0");
        assert_eq!(c[0].file.file_id, 4);
        assert_eq!(c[0].via, Via::NameMatch);
        // Installed file unknown on Nexus (deleted): the only main file.
        let c = candidates(&files, &[77], "1.0");
        assert_eq!(c.len(), 1);
        assert_eq!(c[0].via, Via::SingleMain);
        // Installed file is current: nothing to do.
        assert!(candidates(&files, &[4], "2.0").is_empty());
    }

    #[test]
    fn changelog_excerpt_and_hints() {
        let log: BTreeMap<String, Vec<String>> = [
            ("1.0", vec!["Initial"]),
            (
                "1.10",
                vec!["Requires Address Library for SKSE now", "Supports 1.6.1170"],
            ),
            ("1.2", vec!["Fixed typo"]),
            ("2.0", vec!["Not save safe, start a new game"]),
        ]
        .into_iter()
        .map(|(k, v)| (k.to_string(), v.into_iter().map(String::from).collect()))
        .collect();
        let ex = changelog_between(&log, "1.0", "1.10");
        assert_eq!(
            ex.iter().map(|e| e.0.as_str()).collect::<Vec<_>>(),
            ["1.2", "1.10"]
        );
        let h = hints(&ex);
        assert!(h.requirements && h.skse && !h.savegame);
        assert_eq!(h.game_versions, ["1.6.1170"]);
        assert_eq!(risk(&h, "1.0", "1.10", false, false, 0.95), Risk::High);
        let all = changelog_between(&log, "1.10", "");
        assert!(hints(&all).savegame);
        assert_eq!(changelog_between(&log, "", "").len(), 1);
        assert_eq!(
            risk(&Hints::default(), "1.0", "1.1", false, false, 0.95),
            Risk::Low
        );
        assert_eq!(
            risk(&Hints::default(), "1.9", "2.0", false, false, 0.95),
            Risk::Medium
        );
    }

    #[test]
    fn similarity_ignores_versions() {
        assert!(name_similarity("SkyUI_5_2_SE-12604-5-2SE.7z", "SkyUI 5 3 SE") > 0.6);
        assert!(name_similarity("Main File", "Optional Patches") < 0.2);
    }
}

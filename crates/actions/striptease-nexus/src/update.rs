//! Deterministic part of an update (PLAN 4.6.9): which Nexus file replaces the installed
//! one, what the changelog says since the installed version, and warning signs. The AI
//! (or the user) decides from this; nothing here downloads or installs.

use std::cmp::{Ordering, Reverse};
use std::collections::{BTreeMap, HashSet};

use serde::Serialize;
use striptease_core::version;

use crate::api::{FileInfo, FileList, category};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Via {
    /// The author linked the installed file to this one ("file updates" on Nexus).
    Chain,
    /// Same kind of file with the same name (but for the version), uploaded later.
    NameMatch,
    /// The only current main file (the installed one is no longer listed).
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

/// Why a file is not a candidate. Ordered: the later, the closer it came to being one
/// (with several installed files, the closest miss is reported).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Why {
    /// The installed file is not in the file list, so there is nothing to compare with.
    InstalledUnknown,
    /// The author linked another file as the successor.
    OtherLinked,
    /// Another kind (main, optional, ...) than the installed file.
    OtherKind,
    /// The name differs too much from the installed file's.
    OtherName,
    /// Not newer than the installed file, which is still current.
    NotNewer,
    /// A newer file with a similar name: maybe renamed, maybe for something else (patches
    /// of one page often differ in a single word). Only the user can tell.
    SimilarName,
    /// Not a replacement but an addition: a patch for the installed main file.
    Patch,
}

/// A file of the mod page that is not offered as an update by itself; the user can still
/// pick it.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Skipped {
    pub file: FileInfo,
    pub why: Why,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Replacements {
    /// Best first.
    pub candidates: Vec<Candidate>,
    pub skipped: Vec<Skipped>,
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

/// True if two file titles name the same thing: their words are the same, apart from
/// versions ("1.2b") and words that do not tell files of a page apart.
fn same_name(a: &str, b: &str) -> bool {
    const NEUTRAL: [&str; 6] = ["main", "file", "version", "se", "sse", "ae"];
    let is_version = |t: &str| {
        let digits = t.strip_prefix('v').unwrap_or(t);
        // "2k" and "4k" are texture sizes.
        digits
            .strip_suffix(|c: char| c.is_ascii_lowercase() && c != 'k')
            .is_some_and(|d| !d.is_empty() && d.chars().all(|c| c.is_ascii_digit()))
    };
    let words = |name: &str| {
        let mut t = name_tokens(name);
        t.retain(|t| !NEUTRAL.contains(&t.as_str()) && !is_version(t));
        t
    };
    words(a) == words(b)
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

/// True if `f` is a patch on top of the main file `main`: authors upload small fixes as
/// "update files" with a higher version and leave the main file in place.
fn is_patch(main: &FileInfo, f: &FileInfo) -> bool {
    main.is_current()
        && main.category_id == category::MAIN
        && f.category_id == category::UPDATE
        && f.uploaded_timestamp >= main.uploaded_timestamp
        && version::is_newer(&f.version, &main.version)
}

/// How well `f` (a current file) replaces the installed file `id`, or why it is not
/// offered for it.
fn assess(files: &FileList, id: i64, f: &FileInfo) -> Result<(Via, f32), Why> {
    let by_id = |id: i64| files.files.iter().find(|f| f.file_id == id);
    let old = by_id(id);
    if old.is_some_and(|old| is_patch(old, f)) {
        return Err(Why::Patch);
    }
    // A link from a main file to its patch does not make the patch a replacement.
    let linked = follow_chain(files, id)
        .and_then(by_id)
        .filter(|next| next.is_current() && !old.is_some_and(|old| is_patch(old, next)));
    if let Some(next) = linked {
        return if f.file_id == next.file_id {
            Ok((Via::Chain, 0.95))
        } else {
            Err(Why::OtherLinked)
        };
    }
    let still_current = old.is_some_and(FileInfo::is_current);
    let is_main = |f: &FileInfo| f.category_id == category::MAIN;
    let Some(old) = old else {
        let mains = files.files.iter().filter(|f| is_main(f)).count();
        return if is_main(f) && mains == 1 {
            Ok((Via::SingleMain, 0.7))
        } else {
            Err(Why::InstalledUnknown)
        };
    };
    let sim = name_similarity(&old.name, &f.name);
    // Nexus forgets the kind of old files: mostly main files, but a patch is known by
    // its (nearly) same name.
    let same_kind = if still_current {
        f.category_id == old.category_id
    } else {
        is_main(f) || (f.category_id == category::UPDATE && sim >= 0.8)
    };
    if !same_kind {
        return Err(Why::OtherKind);
    }
    if sim < 0.5 {
        return Err(Why::OtherName);
    }
    let newer = f.uploaded_timestamp > old.uploaded_timestamp
        && (old.version.is_empty() || version::is_newer(&f.version, &old.version));
    if still_current && !newer {
        return Err(Why::NotNewer);
    }
    if !same_name(&old.name, &f.name) {
        return Err(Why::SimilarName);
    }
    Ok((Via::NameMatch, 0.5 + 0.4 * sim))
}

/// Sorts the current files of a mod page into candidates for replacing the installed files and
/// the rest. No candidates when the installed file is current and nothing newer of its
/// kind exists.
pub fn replacements(files: &FileList, installed: &[i64]) -> Replacements {
    let mut out = Replacements::default();
    for f in files.files.iter().filter(|f| f.is_current()) {
        let mut best: Result<(Via, f32), Why> = Err(Why::InstalledUnknown);
        for &id in installed.iter().filter(|id| **id != f.file_id) {
            best = match (best, assess(files, id, f)) {
                (Ok(a), Ok(b)) => Ok(if b.1 > a.1 { b } else { a }),
                (Ok(a), Err(_)) | (Err(_), Ok(a)) => Ok(a),
                (Err(a), Err(b)) => Err(a.max(b)),
            };
        }
        match best {
            Ok((via, confidence)) => out.candidates.push(Candidate {
                file: f.clone(),
                via,
                confidence,
            }),
            Err(_) if installed.contains(&f.file_id) => {}
            Err(why) => out.skipped.push(Skipped {
                file: f.clone(),
                why,
            }),
        }
    }
    out.candidates.sort_by(|a, b| {
        b.confidence
            .partial_cmp(&a.confidence)
            .unwrap_or(Ordering::Equal)
            .then(b.file.uploaded_timestamp.cmp(&a.file.uploaded_timestamp))
    });
    out.skipped
        .sort_by_key(|s| Reverse(s.file.uploaded_timestamp));
    out
}

/// True if one of the files `owned` is a patch for `main`, or an old version of one (whose
/// own mod then has the update).
fn has_patch(files: &FileList, main: &FileInfo, owned: &[i64]) -> bool {
    files
        .files
        .iter()
        .filter(|f| owned.contains(&f.file_id))
        .any(|f| {
            is_patch(main, f)
                || (!f.is_current()
                    && replacements(files, &[f.file_id])
                        .candidates
                        .first()
                        .is_some_and(|c| is_patch(main, &c.file)))
        })
}

/// True if the installed files (of a mod with version `installed_version`) are surely the
/// newest of their kind, whatever version the mod page has: a patch or optional file has
/// its own version, which says nothing next to the page's. A main file with patches on
/// Nexus needs one of them among `owned`, the files installed from the page by any mod.
/// False when in doubt; files up to the version `ignored` (the update the user chose to
/// ignore, or empty) raise none.
pub fn is_newest(
    files: &FileList,
    installed: &[i64],
    installed_version: &str,
    owned: &[i64],
    ignored: &str,
) -> bool {
    let unseen = |f: &FileInfo| ignored.is_empty() || version::is_newer(&f.version, ignored);
    let is_main = |f: &FileInfo| f.category_id == category::MAIN;
    let newest = |f: &FileInfo| {
        let others = || {
            files
                .files
                .iter()
                .filter(|o| o.file_id != f.file_id && unseen(o))
        };
        f.is_current()
            // A later main file may be the successor under a new name; one with the same
            // version is a variant (texture sizes).
            && !(is_main(f)
                && others().any(|o| {
                    is_main(o)
                        && o.uploaded_timestamp > f.uploaded_timestamp
                        && version::is_newer(&o.version, &f.version)
                }))
            && (!others().any(|o| is_patch(f, o)) || has_patch(files, f, owned))
    };
    let of = |id: &i64| files.files.iter().find(|f| f.file_id == *id);
    !installed_version.is_empty()
        && installed.iter().all(|id| of(id).is_some_and(newest))
        // Otherwise the installed version is wrong (a merged patch may be newer than it).
        && installed
            .iter()
            .filter_map(of)
            .any(|f| !version::is_newer(&f.version, installed_version))
        && replacements(files, installed).candidates.is_empty()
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
        let c = replacements(&files, &[1]).candidates;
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
        let c = replacements(&files, &[1]).candidates;
        assert_eq!(c[0].file.file_id, 4);
        assert_eq!(c[0].via, Via::NameMatch);
        // Installed file unknown on Nexus (deleted): the only main file.
        let c = replacements(&files, &[77]).candidates;
        assert_eq!(c.len(), 1);
        assert_eq!(c[0].via, Via::SingleMain);
        // Installed file is current: nothing to do.
        assert!(replacements(&files, &[4]).candidates.is_empty());
    }

    #[test]
    fn says_why_files_are_skipped() {
        let mut files = FileList {
            files: vec![
                file(1, "Cool Mod", "1.0", category::MAIN, 5),
                file(2, "Cool Mod", "0.9", category::MAIN, 2),
                file(3, "Texture Pack", "2.0", category::MAIN, 6),
                file(4, "Cool Mod Patch", "2.0", category::OPTIONAL, 7),
                file(5, "Cool Mod", "0.8", category::OLD_VERSION, 1),
                file(6, "Cool Mod", "0.7", category::DELETED, 1),
                file(7, "Cool Mod", "2.0", category::MAIN, 8),
            ],
            file_updates: vec![],
        };
        let whys = |files: &FileList, installed: &[i64]| {
            replacements(files, installed)
                .skipped
                .iter()
                .map(|s| (s.file.file_id, s.why))
                .collect::<Vec<_>>()
        };
        assert_eq!(
            whys(&files, &[1]),
            [(4, Why::OtherKind), (3, Why::OtherName), (2, Why::NotNewer),]
        );
        // Nothing to compare with: every current file is still listed.
        assert_eq!(whys(&files, &[77])[0], (7, Why::InstalledUnknown));
        assert_eq!(whys(&files, &[]).len(), 5);
        // The closest miss counts: 3 is no successor of 4 (kind) nor of 1 (name).
        assert!(whys(&files, &[4, 1]).contains(&(3, Why::OtherName)));
        files.file_updates.push(upd(1, 7, 8));
        assert!(whys(&files, &[1]).contains(&(3, Why::OtherLinked)));
    }

    #[test]
    fn a_current_patch_is_the_newest_despite_the_page_version() {
        // Like Nexus mod 15755: the page is at 1.3, the optional patch at 1.1.
        let mut files = FileList {
            files: vec![
                file(1, "Soul Trap", "1.3", category::MAIN, 9),
                file(2, "Rustic patch", "1.1", category::OPTIONAL, 5),
                file(3, "Rustic patch", "1.0", category::OLD_VERSION, 3),
            ],
            file_updates: vec![upd(3, 2, 5)],
        };
        assert!(is_newest(&files, &[2], "1.1.0.0", &[], ""));
        assert!(is_newest(&files, &[1], "1.3", &[], ""));
        // Outdated, unknown on Nexus, nothing recorded, or a wrong installed version.
        assert!(!is_newest(&files, &[3], "1.0", &[], ""));
        assert!(!is_newest(&files, &[2, 3], "1.1", &[], ""));
        assert!(!is_newest(&files, &[77], "1.1", &[], ""));
        assert!(!is_newest(&files, &[], "1.1", &[], ""));
        assert!(!is_newest(&files, &[2], "1.0", &[], ""));
        // A later main file with another name may be the successor of a main file only.
        files
            .files
            .push(file(4, "Remastered", "2.0", category::MAIN, 10));
        assert!(!is_newest(&files, &[1], "1.3", &[], ""));
        assert!(is_newest(&files, &[2], "1.1", &[], ""));
    }

    #[test]
    fn an_installed_patch_belongs_to_its_main_file() {
        // Like Nexus mod 43158: main file 7.0, "main plugin update" 7.1 on top of it.
        let mut files = FileList {
            files: vec![
                file(1, "Lux (main)", "7.0", category::MAIN, 5),
                file(2, "Lux (main plugin update)", "7.1", category::UPDATE, 8),
                file(
                    3,
                    "Lux (main plugin update)",
                    "7.0.1",
                    category::ARCHIVED,
                    6,
                ),
                file(4, "Lux (main)", "6.9", category::ARCHIVED, 1),
            ],
            // Even when the author links the patch as the successor.
            file_updates: vec![upd(1, 2, 8)],
        };
        let r = replacements(&files, &[1]);
        assert!(r.candidates.is_empty());
        assert_eq!(r.skipped[0].why, Why::Patch);
        assert!(!is_newest(&files, &[1], "7.0", &[1], ""));
        assert!(is_newest(&files, &[1], "7.0", &[1, 2], ""));
        assert!(is_newest(&files, &[1, 2], "7.0", &[1, 2], ""));
        // An outdated patch: the update is one for the patch, not for the main file.
        assert!(is_newest(&files, &[1], "7.0", &[1, 3], ""));
        assert!(!is_newest(&files, &[3], "7.0.1", &[1, 3], ""));
        assert_eq!(replacements(&files, &[3]).candidates[0].file.file_id, 2);
        // An old main file still gets the new main file, not the patch.
        files.file_updates.clear();
        assert_eq!(replacements(&files, &[4]).candidates[0].file.file_id, 1);
        assert!(!is_newest(&files, &[4], "6.9", &[4, 2], ""));
        // A patch that is not newer than the main file is already part of it.
        files.files[1].version = "7.0".into();
        assert!(is_newest(&files, &[1], "7.0", &[1], ""));
    }

    #[test]
    fn variants_of_a_main_file_are_no_successors() {
        // Like Nexus mod 42558: texture sizes uploaded one after another, one patch for all.
        let files = FileList {
            files: vec![
                file(1, "Cloaks 4k", "1.0", category::MAIN, 1),
                file(2, "Cloaks 2k", "1.0", category::MAIN, 2),
                file(3, "Cloaks 1k", "1.0", category::MAIN, 3),
                file(4, "Cloaks Mesh Update 1.2", "1.2", category::UPDATE, 9),
            ],
            file_updates: vec![],
        };
        assert!(is_newest(&files, &[2], "1.0.0.0", &[2, 4], ""));
        assert!(!is_newest(&files, &[2], "1.0.0.0", &[2], ""));
    }

    #[test]
    fn other_files_of_the_page_are_no_replacements() {
        // Like Nexus mods 96876 and 100818: an archived patch is not replaced by the main
        // mod, and a patch not by the patch for another mod.
        let files = FileList {
            files: vec![
                file(1, "Gourmet - USSEP Patch", "1.0", category::ARCHIVED, 1),
                file(2, "Gourmet - A Cooking Overhaul", "1.2", category::MAIN, 9),
                file(3, "ADO - Ordinator Patch", "1.1", category::OPTIONAL, 2),
                file(
                    4,
                    "ADO - ForcefulTongue Patch",
                    "1.2b",
                    category::OPTIONAL,
                    5,
                ),
            ],
            file_updates: vec![],
        };
        let why = |installed: i64, id: i64| {
            let r = replacements(&files, &[installed]);
            assert!(r.candidates.is_empty());
            r.skipped.iter().find(|s| s.file.file_id == id).unwrap().why
        };
        assert_eq!(why(1, 2), Why::OtherName);
        assert_eq!(why(3, 4), Why::SimilarName);
        assert!(is_newest(&files, &[3], "1.1", &[3], ""));
        assert!(!is_newest(&files, &[1], "1.0", &[1], ""));
    }

    #[test]
    fn same_name_ignores_versions_only() {
        assert!(same_name("Cool Mod SE 1.0a", "Cool Mod v2.1b (main file)"));
        assert!(!same_name("Cool Mod 2k", "Cool Mod 4k"));
        assert!(!same_name("Wheeler - Refined - Patch", "Wheeler - Refined"));
        assert!(!same_name("Snowburst", "Snowburst PBR"));
    }

    #[test]
    fn an_ignored_update_stays_ignored_until_a_newer_file_fits() {
        // Like Nexus mod 78809: another main file that may be the successor, and patches
        // for other mods that keep raising the version of the page.
        let mut files = FileList {
            files: vec![
                file(1, "Shrines - FIXES", "4.3", category::MAIN, 1),
                file(2, "Shrines - WINTERSUN Fixes", "5.7", category::MAIN, 5),
                file(3, "Shrines - Bruma", "7.6", category::OPTIONAL, 9),
            ],
            file_updates: vec![],
        };
        assert!(!is_newest(&files, &[1], "4.3.0.0", &[1], ""));
        assert!(!is_newest(&files, &[1], "4.3.0.0", &[1], "4.6.0.0"));
        assert!(is_newest(&files, &[1], "4.3.0.0", &[1], "7.5.0.0"));
        // A patch or main file that came after ignoring is news again.
        files
            .files
            .push(file(4, "Shrines hotfix", "7.7", category::UPDATE, 10));
        assert!(!is_newest(&files, &[1], "4.3.0.0", &[1], "7.5.0.0"));
        assert!(is_newest(&files, &[1], "4.3.0.0", &[1], "7.7"));
        // So is a sure successor, whatever was ignored.
        files
            .files
            .push(file(5, "Shrines - FIXES", "7.0", category::MAIN, 11));
        assert!(!is_newest(&files, &[1], "4.3.0.0", &[1], "7.7"));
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

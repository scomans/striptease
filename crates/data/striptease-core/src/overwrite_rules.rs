//! Rules for the overwrite folder: file pattern → move into a mod, treat as log or discard.
//!
//! Programs started through the app write new files into the overwrite folder. Some of
//! them always belong somewhere fixed (BodySlide output into its own mod) or are junk
//! (xEdit reference caches, SKSE plugin logs). A rule names a pattern and what happens to
//! matching files; the first enabled rule that matches a file wins.
//!
//! Patterns are case-insensitive and use `/` between folders:
//! - `*` matches within one folder name, `?` one character, `**` any number of folders.
//! - A pattern without `/` matches a file or folder name at any depth (`*.refcache`,
//!   `SSEEdit Cache`), like in `.gitignore`.
//! - Otherwise it matches the whole path below the overwrite folder; a pattern naming a
//!   folder (`SKSE/Plugins`) also covers everything inside it.

use std::fs;
use std::path::Path;

use serde::{Deserialize, Serialize};

/// What happens to files a rule matches.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RuleAction {
    /// Move into the rule's target mod (same relative path).
    Move,
    /// The files are logs: they stay in the overwrite folder, where the program writes them
    /// again, but the app lists them with the logs instead of the overwrite files.
    Log,
    /// Move to the app's trash (`.striptease/trash/`).
    Discard,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverwriteRule {
    pub pattern: String,
    pub action: RuleAction,
    /// Target mod for [`RuleAction::Move`].
    #[serde(default)]
    pub target: String,
    #[serde(default = "yes")]
    pub enabled: bool,
}

fn yes() -> bool {
    true
}

/// One file of the overwrite folder and the rule (index into the list) that takes it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RuleMatch {
    pub path: String,
    pub rule: usize,
}

/// Matches `path` (relative, `/`-separated) against a rule pattern.
pub fn pattern_matches(pattern: &str, path: &str) -> bool {
    let pattern = pattern.trim().replace('\\', "/");
    let pattern = pattern.trim_matches('/');
    if pattern.is_empty() {
        return false;
    }
    let path = path.to_lowercase();
    let pattern = pattern.to_lowercase();
    let segs: Vec<&str> = path.split('/').collect();
    if !pattern.contains('/') {
        return segs.iter().any(|name| segment_matches(&pattern, name));
    }
    let pat: Vec<&str> = pattern.split('/').collect();
    // A folder pattern also covers its contents.
    (1..=segs.len()).any(|n| segments_match(&pat, &segs[..n]))
}

fn segments_match(pat: &[&str], segs: &[&str]) -> bool {
    match pat.split_first() {
        None => segs.is_empty(),
        Some((&"**", rest)) => (0..=segs.len()).any(|i| segments_match(rest, &segs[i..])),
        Some((p, rest)) => segs
            .split_first()
            .is_some_and(|(s, tail)| segment_matches(p, s) && segments_match(rest, tail)),
    }
}

/// `*` and `?` within one folder or file name.
fn segment_matches(pat: &str, name: &str) -> bool {
    let p: Vec<char> = pat.chars().collect();
    let n: Vec<char> = name.chars().collect();
    // Classic wildcard matching with backtracking to the last `*`.
    let (mut i, mut j) = (0, 0);
    let mut star: Option<(usize, usize)> = None;
    while j < n.len() {
        if i < p.len() && (p[i] == '?' || p[i] == n[j]) {
            i += 1;
            j += 1;
        } else if i < p.len() && p[i] == '*' {
            star = Some((i, j));
            i += 1;
        } else if let Some((si, sj)) = star {
            i = si + 1;
            j = sj + 1;
            star = Some((si, sj + 1));
        } else {
            return false;
        }
    }
    p[i..].iter().all(|&c| c == '*')
}

/// The first enabled rule matching `path`.
pub fn rule_for(rules: &[OverwriteRule], path: &str) -> Option<usize> {
    rules
        .iter()
        .position(|r| r.enabled && pattern_matches(&r.pattern, path))
}

/// All files below `dir` (relative, `/`-separated, sorted). Symlinks are not followed.
pub fn list_files(dir: &Path) -> Vec<String> {
    fn walk(dir: &Path, prefix: &str, out: &mut Vec<String>) {
        let Ok(rd) = fs::read_dir(dir) else { return };
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            let rel = if prefix.is_empty() {
                name
            } else {
                format!("{prefix}/{name}")
            };
            match e.file_type() {
                Ok(t) if t.is_dir() => walk(&e.path(), &rel, out),
                Ok(_) => out.push(rel),
                Err(_) => {}
            }
        }
    }
    let mut out = Vec::new();
    walk(dir, "", &mut out);
    out.sort();
    out
}

/// Which files of the overwrite folder the rules take.
pub fn plan(overwrite_dir: &Path, rules: &[OverwriteRule]) -> Vec<RuleMatch> {
    list_files(overwrite_dir)
        .into_iter()
        .filter_map(|path| rule_for(rules, &path).map(|rule| RuleMatch { path, rule }))
        .collect()
}

/// Files of the overwrite folder that the rules mark as logs.
pub fn marked_logs(overwrite_dir: &Path, rules: &[OverwriteRule]) -> Vec<String> {
    let is_log = |r: &OverwriteRule| r.action == RuleAction::Log;
    if !rules.iter().any(|r| r.enabled && is_log(r)) {
        return Vec::new();
    }
    plan(overwrite_dir, rules)
        .into_iter()
        .filter(|m| is_log(&rules[m.rule]))
        .map(|m| m.path)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_patterns() {
        assert!(pattern_matches(
            "*.refcache",
            "SSEEdit Cache/Skyrim.esm.refcache"
        ));
        assert!(pattern_matches("*.REFCACHE", "a.refcache"));
        assert!(!pattern_matches("*.refcache", "a.refcache.bak"));
        assert!(pattern_matches("sseedit cache", "SSEEdit Cache/x.bin"));
        assert!(pattern_matches(
            "SKSE/Plugins/*.log",
            "skse/plugins/Foo.log"
        ));
        assert!(!pattern_matches(
            "SKSE/Plugins/*.log",
            "SKSE/Plugins/sub/Foo.log"
        ));
        assert!(pattern_matches(
            "SKSE/Plugins/**/*.log",
            "SKSE/Plugins/sub/Foo.log"
        ));
        assert!(pattern_matches(
            "SKSE/Plugins/**/*.log",
            "SKSE/Plugins/Foo.log"
        ));
        // A folder covers its contents.
        assert!(pattern_matches(
            "meshes/actors",
            "meshes/actors/character/body.nif"
        ));
        assert!(pattern_matches("meshes/**", "meshes/a/b.nif"));
        assert!(!pattern_matches("meshes/actors", "meshes/actorsx/b.nif"));
        assert!(pattern_matches("\\meshes\\a?.nif\\", "Meshes/ab.nif"));
        assert!(pattern_matches("**/*.tmp", "x.tmp"));
        assert!(!pattern_matches("", "x"));
        assert!(!pattern_matches("  ", "x"));
    }

    #[test]
    fn first_enabled_rule_wins_and_plans_files() {
        let dir = std::env::temp_dir().join(format!("st-owrules-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("SKSE/Plugins")).unwrap();
        fs::create_dir_all(dir.join("meshes/actors")).unwrap();
        fs::write(dir.join("SKSE/Plugins/a.log"), "x").unwrap();
        fs::write(dir.join("SKSE/Plugins/a.ini"), "x").unwrap();
        fs::write(dir.join("meshes/actors/b.nif"), "x").unwrap();
        fs::write(dir.join("c.refcache"), "x").unwrap();
        let rule = |p: &str, a, t: &str, e| OverwriteRule {
            pattern: p.into(),
            action: a,
            target: t.into(),
            enabled: e,
        };
        let rules = vec![
            rule("*.log", RuleAction::Move, "Logs", false),
            rule("SKSE/Plugins/*.log", RuleAction::Discard, "", true),
            rule("meshes", RuleAction::Move, "BodySlide Output", true),
            rule("*", RuleAction::Discard, "", true),
        ];
        let got: Vec<(String, usize)> = plan(&dir, &rules)
            .into_iter()
            .map(|m| (m.path, m.rule))
            .collect();
        assert_eq!(
            got,
            vec![
                ("SKSE/Plugins/a.ini".into(), 3),
                ("SKSE/Plugins/a.log".into(), 1),
                ("c.refcache".into(), 3),
                ("meshes/actors/b.nif".into(), 2),
            ]
        );
        assert!(marked_logs(&dir, &rules).is_empty());
        // An earlier rule takes a.log; the disabled one does not count.
        let rules = vec![
            rule("*.ini", RuleAction::Log, "", false),
            rule("a.log", RuleAction::Discard, "", true),
            rule("SKSE", RuleAction::Log, "", true),
        ];
        assert_eq!(marked_logs(&dir, &rules), ["SKSE/Plugins/a.ini"]);
        let _ = fs::remove_dir_all(&dir);
    }
}

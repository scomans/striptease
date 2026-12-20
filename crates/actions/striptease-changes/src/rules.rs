//! LOOT user rules (PLAN 4.6.4): "load X after Y" and group assignments, each with the
//! reason it was added.
//!
//! The rules are kept in `.striptease/loot-rules.json` (the source of truth, with reason
//! and origin), and `.striptease/loot-userlist.yaml` is generated from it after every
//! change. The YAML file is a regular LOOT userlist: the reasons appear as comments,
//! libloot loads it for every LOOT sort of the app, and LOOT itself can read it.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use striptease_core::fsutil::write_atomic;

use crate::ops::Operation;
use crate::{ChangeError, Result, io};

const RULES_FILE: &str = "loot-rules.json";
const USERLIST_FILE: &str = "loot-userlist.yaml";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LootRule {
    pub plugin: String,
    #[serde(default)]
    pub load_after: Vec<String>,
    #[serde(default)]
    pub group: Option<String>,
    pub reason: String,
    /// Who added it (`user`, `claude`, …).
    pub source: String,
    /// The change set that added it.
    #[serde(default)]
    pub change_set: Option<i64>,
    /// Unix time in milliseconds.
    pub added_at: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuleSet {
    #[serde(default)]
    pub format: u32,
    #[serde(default)]
    pub rules: Vec<LootRule>,
}

fn rules_path(data_dir: &Path) -> PathBuf {
    data_dir.join(RULES_FILE)
}

fn userlist_path(data_dir: &Path) -> PathBuf {
    data_dir.join(USERLIST_FILE)
}

/// The rules after a change set's rule operations, and what changed.
#[derive(Debug, Clone)]
pub struct RuleChange {
    pub rules: RuleSet,
    /// Rules added or replaced (the last one per plugin).
    pub added: Vec<LootRule>,
    /// Plugins whose rule was removed.
    pub removed: Vec<String>,
    pub warnings: Vec<String>,
}

impl RuleSet {
    /// Applies the `addLootRule` and `removeLootRule` operations of `ops` (others are
    /// skipped). `known` holds the lower-case names of the plugins in the load order; a
    /// rule must be for one of them. New rules are recorded as added by `actor` in
    /// `change_set` at `at` (Unix ms). Fails on invalid names and when the rules would
    /// form a cycle.
    pub fn apply(
        &self,
        ops: &[Operation],
        known: &HashSet<String>,
        actor: &str,
        change_set: Option<i64>,
        at: i64,
    ) -> Result<RuleChange> {
        let mut rules = self.clone();
        let mut added: Vec<LootRule> = Vec::new();
        let mut removed = Vec::new();
        let mut warnings = Vec::new();
        for op in ops {
            match op {
                Operation::AddLootRule {
                    plugin,
                    load_after,
                    group,
                    reason,
                } => {
                    check_plugin_name(plugin)?;
                    if !known.contains(&plugin.to_lowercase()) {
                        return Err(ChangeError::Invalid(format!(
                            "addLootRule: no plugin named \"{plugin}\""
                        )));
                    }
                    for a in load_after {
                        check_plugin_name(a)?;
                        if !known.contains(&a.to_lowercase()) {
                            warnings.push(format!(
                                "LOOT rule for {plugin}: {a} is not installed (the rule ignores it until it is)"
                            ));
                        }
                    }
                    let rule = LootRule {
                        plugin: plugin.clone(),
                        load_after: load_after.clone(),
                        group: group.clone().filter(|g| !g.trim().is_empty()),
                        reason: reason.trim().to_string(),
                        source: actor.to_string(),
                        change_set,
                        added_at: at,
                    };
                    added.retain(|r| !r.plugin.eq_ignore_ascii_case(plugin));
                    added.push(rule.clone());
                    rules.upsert(rule);
                }
                Operation::RemoveLootRule { plugin, .. } => {
                    if rules.remove(plugin) {
                        added.retain(|r| !r.plugin.eq_ignore_ascii_case(plugin));
                        removed.push(plugin.clone());
                    } else {
                        warnings.push(format!("{plugin} has no LOOT rule to remove"));
                    }
                }
                _ => {}
            }
        }
        if let Some(c) = rules.cycle() {
            return Err(ChangeError::Invalid(format!(
                "the LOOT rules would form a cycle: {}",
                c.join(" → ")
            )));
        }
        Ok(RuleChange {
            rules,
            added,
            removed,
            warnings,
        })
    }

    /// Reads the rules (empty when the file is missing).
    pub fn load(data_dir: &Path) -> Result<Self> {
        let path = rules_path(data_dir);
        match fs::read(&path) {
            Ok(b) => Ok(serde_json::from_slice(&b)?),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Self::default()),
            Err(e) => Err(io(&path)(e)),
        }
    }

    /// Writes the rules and regenerates the userlist; without rules both files go.
    pub fn save(&self, data_dir: &Path) -> Result<()> {
        let rules = rules_path(data_dir);
        let userlist = userlist_path(data_dir);
        if self.rules.is_empty() {
            for p in [&rules, &userlist] {
                match fs::remove_file(p) {
                    Ok(()) => {}
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                    Err(e) => return Err(io(p)(e)),
                }
            }
            return Ok(());
        }
        fs::create_dir_all(data_dir).map_err(io(data_dir))?;
        let mut copy = self.clone();
        copy.format = 1;
        write_atomic(&rules, &serde_json::to_vec_pretty(&copy)?).map_err(io(&rules))?;
        write_atomic(&userlist, self.to_yaml().as_bytes()).map_err(io(&userlist))
    }

    /// Adds a rule, replacing an existing one for the same plugin.
    fn upsert(&mut self, rule: LootRule) {
        match self
            .rules
            .iter_mut()
            .find(|r| r.plugin.eq_ignore_ascii_case(&rule.plugin))
        {
            Some(r) => *r = rule,
            None => self.rules.push(rule),
        }
        self.rules.sort_by_key(|r| r.plugin.to_lowercase());
    }

    /// Removes the rule of a plugin; returns whether there was one.
    fn remove(&mut self, plugin: &str) -> bool {
        let before = self.rules.len();
        self.rules
            .retain(|r| !r.plugin.eq_ignore_ascii_case(plugin));
        before != self.rules.len()
    }

    /// Checks that the "load after" rules do not form a cycle among themselves (LOOT
    /// would refuse to sort). Returns the cycle as plugin names.
    fn cycle(&self) -> Option<Vec<String>> {
        use std::collections::HashMap;
        let edges: HashMap<String, Vec<String>> = self
            .rules
            .iter()
            .map(|r| {
                (
                    r.plugin.to_lowercase(),
                    r.load_after.iter().map(|a| a.to_lowercase()).collect(),
                )
            })
            .collect();
        // 0 = unvisited, 1 = on the stack, 2 = done
        let mut state: HashMap<&str, u8> = HashMap::new();
        fn visit<'a>(
            n: &'a str,
            edges: &'a HashMap<String, Vec<String>>,
            state: &mut HashMap<&'a str, u8>,
            stack: &mut Vec<&'a str>,
        ) -> Option<Vec<String>> {
            match state.get(n) {
                Some(1) => {
                    let at = stack.iter().position(|s| *s == n).unwrap_or(0);
                    let mut c: Vec<String> = stack[at..].iter().map(|s| s.to_string()).collect();
                    c.push(n.to_string());
                    return Some(c);
                }
                Some(2) => return None,
                _ => {}
            }
            state.insert(n, 1);
            stack.push(n);
            if let Some(next) = edges.get(n) {
                for m in next {
                    if let Some(c) = visit(m, edges, state, stack) {
                        return Some(c);
                    }
                }
            }
            stack.pop();
            state.insert(n, 2);
            None
        }
        let mut keys: Vec<&String> = edges.keys().collect();
        keys.sort();
        for k in keys {
            let mut stack = Vec::new();
            if let Some(c) = visit(k, &edges, &mut state, &mut stack) {
                return Some(c);
            }
        }
        None
    }

    /// The LOOT userlist, with each rule's reason and origin as comments.
    pub fn to_yaml(&self) -> String {
        let mut out = String::from(
            "# LOOT userlist generated by S.T.R.I.P.T.E.A.S.E. from loot-rules.json.\n\
             # Change the rules in the app (Changes page); edits here are overwritten.\n",
        );
        if self.rules.is_empty() {
            out.push_str("plugins: []\n");
            return out;
        }
        out.push_str("plugins:\n");
        for r in &self.rules {
            for line in r.reason.lines().filter(|l| !l.trim().is_empty()) {
                out.push_str("  # ");
                out.push_str(line.trim());
                out.push('\n');
            }
            out.push_str(&format!("  # Added by {}", r.source));
            if let Some(id) = r.change_set {
                out.push_str(&format!(" (change set {id})"));
            }
            out.push_str(&format!(" on {}\n", date(r.added_at)));
            out.push_str(&format!("  - name: {}\n", quote(&r.plugin)));
            if let Some(g) = &r.group {
                out.push_str(&format!("    group: {}\n", quote(g)));
            }
            if !r.load_after.is_empty() {
                out.push_str("    after:\n");
                for a in &r.load_after {
                    out.push_str(&format!("      - {}\n", quote(a)));
                }
            }
        }
        out
    }
}

/// YAML single-quoted scalar.
fn quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

/// `YYYY-MM-DD` (UTC) of a Unix time in milliseconds.
pub(crate) fn date(ms: i64) -> String {
    // Civil-from-days (Howard Hinnant), valid for the whole i64 day range we use.
    let days = ms.div_euclid(86_400_000);
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}")
}

/// Rejects names that cannot appear in a userlist entry.
fn check_plugin_name(name: &str) -> Result<()> {
    let lower = name.to_lowercase();
    if name.trim() != name
        || name.is_empty()
        || name.contains(['\n', '\r', '/', '\\'])
        || !(lower.ends_with(".esp") || lower.ends_with(".esm") || lower.ends_with(".esl"))
    {
        return Err(ChangeError::Invalid(format!(
            "\"{name}\" is not a plugin file name"
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rule(plugin: &str, after: &[&str]) -> LootRule {
        LootRule {
            plugin: plugin.into(),
            load_after: after.iter().map(|s| s.to_string()).collect(),
            group: None,
            reason: "because\nof reasons".into(),
            source: "claude".into(),
            change_set: Some(3),
            added_at: 1_796_515_200_000,
        }
    }

    #[test]
    fn yaml_has_reasons_and_quotes() {
        let mut set = RuleSet::default();
        set.upsert(rule("Patch's.esp", &["A.esm"]));
        let mut g = rule("b.esp", &[]);
        g.group = Some("Late Loaders".into());
        set.upsert(g);
        let y = set.to_yaml();
        assert!(y.contains("  # because\n  # of reasons\n"));
        assert!(y.contains("(change set 3) on 2026-12-06"));
        assert!(y.contains("  - name: 'Patch''s.esp'\n    after:\n      - 'A.esm'\n"));
        assert!(y.contains("  - name: 'b.esp'\n    group: 'Late Loaders'\n"));
        // b.esp sorts before patch's.esp
        assert!(y.find("b.esp").unwrap() < y.find("Patch").unwrap());
    }

    #[test]
    fn upsert_remove_cycle_and_files() {
        let dir = std::env::temp_dir().join(format!("st-rules-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let mut set = RuleSet::default();
        set.upsert(rule("a.esp", &["b.esp"]));
        set.upsert(rule("b.esp", &["c.esp"]));
        assert!(set.cycle().is_none());
        set.upsert(rule("C.esp", &["A.ESP"]));
        assert_eq!(set.cycle().unwrap().len(), 4);
        set.upsert(rule("c.esp", &[]));
        assert!(set.cycle().is_none());
        assert_eq!(set.rules.len(), 3, "upsert replaces case-insensitively");
        set.save(&dir).unwrap();
        assert!(userlist_path(&dir).is_file());
        assert_eq!(RuleSet::load(&dir).unwrap().rules, set.rules);
        assert!(set.remove("A.esp"));
        assert!(!set.remove("A.esp"));
        set.rules.clear();
        set.save(&dir).unwrap();
        assert!(!rules_path(&dir).exists() && !userlist_path(&dir).exists());
        let _ = fs::remove_dir_all(&dir);
        assert!(check_plugin_name("x.esp").is_ok());
        assert!(check_plugin_name("../x.esp").is_err());
        assert!(check_plugin_name("x.txt").is_err());
    }

    #[test]
    fn apply_adds_removes_and_refuses_cycles() {
        let known: HashSet<String> = ["a.esp", "b.esp"].map(String::from).into();
        let add = |plugin: &str, after: &[&str]| Operation::AddLootRule {
            plugin: plugin.into(),
            load_after: after.iter().map(|s| s.to_string()).collect(),
            group: Some(" ".into()),
            reason: " why ".into(),
        };
        let remove = |plugin: &str| Operation::RemoveLootRule {
            plugin: plugin.into(),
            reason: None,
        };
        let c = RuleSet::default()
            .apply(
                &[add("A.esp", &["gone.esp"])],
                &known,
                "claude",
                Some(7),
                42,
            )
            .unwrap();
        assert_eq!(c.added.len(), 1);
        let r = &c.added[0];
        assert_eq!((r.group.as_deref(), r.reason.as_str()), (None, "why"));
        assert_eq!(
            (r.source.as_str(), r.change_set, r.added_at),
            ("claude", Some(7), 42)
        );
        assert_eq!(c.warnings.len(), 1, "{:?}", c.warnings);

        let c2 = c
            .rules
            .apply(
                &[remove("a.esp"), remove("b.esp")],
                &known,
                "user",
                None,
                43,
            )
            .unwrap();
        assert!(c2.rules.rules.is_empty());
        assert_eq!(c2.removed, ["a.esp"]);
        assert_eq!(c2.warnings, ["b.esp has no LOOT rule to remove"]);

        let ops = [add("a.esp", &["b.esp"]), add("b.esp", &["a.esp"])];
        assert!(
            RuleSet::default()
                .apply(&ops, &known, "u", None, 0)
                .is_err()
        );
        assert!(
            RuleSet::default()
                .apply(&[add("x.esp", &[])], &known, "u", None, 0)
                .is_err()
        );
        assert!(
            RuleSet::default()
                .apply(&[add("a.txt", &[])], &known, "u", None, 0)
                .is_err()
        );
    }
}

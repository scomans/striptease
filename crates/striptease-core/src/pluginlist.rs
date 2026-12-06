//! Plugin lists of a profile: `plugins.txt` (active plugins) and `loadorder.txt` (order
//! of all plugins), as MO2 writes them.
//!
//! - `plugins.txt`: one plugin per line, `*` marks an active plugin; lines starting
//!   with `#` are comments. Implicitly active masters are not listed.
//! - `loadorder.txt`: every plugin in load order, including the implicit masters.
//!
//! Read-only here; writing follows in Phase 4 (libloadorder).

use std::collections::HashSet;

/// One plugin of the profile in load order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PluginEntry {
    pub name: String,
    pub active: bool,
    /// Always active, regardless of `plugins.txt` (base game, DLC, Creation Club).
    pub implicit: bool,
}

/// Parses `plugins.txt`: (name, active) in file order.
pub fn parse_plugins_txt(text: &str) -> Vec<(String, bool)> {
    text.lines()
        .map(|l| l.trim_end_matches('\r').trim())
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
        .map(|l| match l.strip_prefix('*') {
            Some(name) => (name.to_string(), true),
            None => (l.to_string(), false),
        })
        .collect()
}

/// Parses `loadorder.txt`: names in order.
pub fn parse_loadorder_txt(text: &str) -> Vec<String> {
    text.lines()
        .map(|l| l.trim_end_matches('\r').trim())
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
        .map(str::to_string)
        .collect()
}

/// Combines the files into the load order. `implicit` are the always-active plugins in
/// their fixed order (only those that exist). Order: implicit plugins first, then
/// `loadorder.txt`, then plugins only listed in `plugins.txt`.
pub fn build_load_order(
    plugins_txt: &str,
    loadorder_txt: Option<&str>,
    implicit: &[String],
) -> Vec<PluginEntry> {
    let listed = parse_plugins_txt(plugins_txt);
    let active: HashSet<String> = listed
        .iter()
        .filter(|(_, a)| *a)
        .map(|(n, _)| n.to_lowercase())
        .collect();
    let implicit_set: HashSet<String> = implicit.iter().map(|n| n.to_lowercase()).collect();
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    let mut push = |name: &str, out: &mut Vec<PluginEntry>| {
        let key = name.to_lowercase();
        if !seen.insert(key.clone()) {
            return;
        }
        let implicit = implicit_set.contains(&key);
        out.push(PluginEntry {
            name: name.to_string(),
            active: implicit || active.contains(&key),
            implicit,
        });
    };
    for name in implicit {
        push(name, &mut out);
    }
    for name in loadorder_txt.map(parse_loadorder_txt).unwrap_or_default() {
        push(&name, &mut out);
    }
    for (name, _) in &listed {
        push(name, &mut out);
    }
    out
}

/// Parses `Skyrim.ccc` (Creation Club plugins that load implicitly).
pub fn parse_ccc(text: &str) -> Vec<String> {
    parse_loadorder_txt(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn combines_lists() {
        let implicit = vec!["Skyrim.esm".to_string(), "Update.esm".to_string()];
        let order = build_load_order(
            "# MO2\r\n*USSEP.esp\r\nOff.esp\r\n*Only In Plugins.esp\n",
            Some("Skyrim.esm\nUpdate.esm\nOff.esp\nussep.esp\nGone.esp\n"),
            &implicit,
        );
        let v: Vec<(&str, bool, bool)> = order
            .iter()
            .map(|e| (e.name.as_str(), e.active, e.implicit))
            .collect();
        assert_eq!(
            v,
            [
                ("Skyrim.esm", true, true),
                ("Update.esm", true, true),
                ("Off.esp", false, false),
                ("ussep.esp", true, false),
                ("Gone.esp", false, false),
                ("Only In Plugins.esp", true, false),
            ]
        );
    }
}

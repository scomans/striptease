//! Plugin lists of a profile: `plugins.txt` (active plugins) and `loadorder.txt` (order
//! of all plugins), as MO2 writes them.
//!
//! - `plugins.txt`: one plugin per line, `*` marks an active plugin; lines starting
//!   with `#` are comments. Implicitly active masters are not listed.
//! - `loadorder.txt`: every plugin in load order, including the implicit masters.
//!
//! Both files are written the way MO2 writes them (header line, CRLF), so MO2 and
//! LOOT keep reading them.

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

/// `plugins.txt` content: every plugin except the implicitly active ones, in load
/// order, `*` before active ones.
pub fn serialize_plugins_txt(order: &[PluginEntry]) -> String {
    let mut out = String::from(crate::modlist::MO2_HEADER);
    out.push_str("\r\n");
    for p in order.iter().filter(|p| !p.implicit) {
        if p.active {
            out.push('*');
        }
        out.push_str(&p.name);
        out.push_str("\r\n");
    }
    out
}

/// `loadorder.txt` content: every plugin in load order, implicit ones included.
pub fn serialize_loadorder_txt(order: &[PluginEntry]) -> String {
    let mut out = String::from(crate::modlist::MO2_HEADER);
    out.push_str("\r\n");
    for p in order {
        out.push_str(&p.name);
        out.push_str("\r\n");
    }
    out
}

/// Parses `Skyrim.ccc` (Creation Club plugins that load implicitly).
pub fn parse_ccc(text: &str) -> Vec<String> {
    parse_loadorder_txt(text)
}

/// A plugin as the missing-master check sees it.
#[derive(Debug, Clone)]
pub struct MasterCheck {
    pub name: String,
    pub active: bool,
    pub implicit: bool,
    /// The file exists (in the data folder or a mod).
    pub present: bool,
    pub masters: Vec<String>,
}

fn loaded(plugins: &[MasterCheck]) -> HashSet<String> {
    plugins
        .iter()
        .filter(|p| p.active && p.present)
        .map(|p| p.name.to_lowercase())
        .collect()
}

/// Active plugins to switch off because a master is not loaded, including those that only
/// lose a master through that (PLAN Phase 9, missing master toggle). In load order.
pub fn plugins_with_missing_masters(plugins: &[MasterCheck]) -> Vec<String> {
    let mut on = loaded(plugins);
    let mut off = HashSet::new();
    loop {
        let before = off.len();
        for p in plugins {
            let key = p.name.to_lowercase();
            if p.implicit || !p.active || off.contains(&key) {
                continue;
            }
            if p.masters.iter().any(|m| !on.contains(&m.to_lowercase())) {
                on.remove(&key);
                off.insert(key);
            }
        }
        if off.len() == before {
            break;
        }
    }
    plugins
        .iter()
        .filter(|p| off.contains(&p.name.to_lowercase()))
        .map(|p| p.name.clone())
        .collect()
}

/// Which of the `stored` (switched off earlier) inactive plugins can be switched on again:
/// present, with every master loaded or restorable itself. In load order.
pub fn restorable_plugins(plugins: &[MasterCheck], stored: &[String]) -> Vec<String> {
    let wanted: HashSet<String> = stored.iter().map(|n| n.to_lowercase()).collect();
    let mut on = loaded(plugins);
    let mut back = HashSet::new();
    loop {
        let before = back.len();
        for p in plugins {
            let key = p.name.to_lowercase();
            if p.active || !p.present || !wanted.contains(&key) || back.contains(&key) {
                continue;
            }
            if p.masters.iter().all(|m| on.contains(&m.to_lowercase())) {
                on.insert(key.clone());
                back.insert(key);
            }
        }
        if back.len() == before {
            break;
        }
    }
    plugins
        .iter()
        .filter(|p| back.contains(&p.name.to_lowercase()))
        .map(|p| p.name.clone())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mc(name: &str, active: bool, present: bool, masters: &[&str]) -> MasterCheck {
        MasterCheck {
            name: name.into(),
            active,
            implicit: false,
            present,
            masters: masters.iter().map(|m| m.to_string()).collect(),
        }
    }

    #[test]
    fn missing_masters_cascade_and_restore() {
        let mut list = vec![
            mc("Skyrim.esm", true, true, &[]),
            mc("Gone.esm", true, false, &[]),
            mc("Off.esp", false, true, &["Skyrim.esm"]),
            mc("A.esp", true, true, &["Skyrim.esm", "Gone.esm"]),
            mc("B.esp", true, true, &["A.esp"]),
            mc("C.esp", true, true, &["off.esp"]),
            mc("Fine.esp", true, true, &["Skyrim.esm"]),
        ];
        list[0].implicit = true;
        assert_eq!(
            plugins_with_missing_masters(&list),
            ["A.esp", "B.esp", "C.esp"]
        );
        for p in &mut list {
            if ["A.esp", "B.esp", "C.esp"].contains(&p.name.as_str()) {
                p.active = false;
            }
        }
        let stored = ["A.esp".to_string(), "B.esp".into(), "C.esp".into()];
        // Gone.esm is still gone: A and B stay off; C needs Off.esp, which is off too.
        assert!(restorable_plugins(&list, &stored).is_empty());
        list[1].present = true;
        list[2].active = true;
        assert_eq!(
            restorable_plugins(&list, &stored),
            ["A.esp", "B.esp", "C.esp"]
        );
    }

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
        let p = serialize_plugins_txt(&order);
        assert_eq!(
            p,
            "# This file was automatically generated by Mod Organizer.\r\nOff.esp\r\n*ussep.esp\r\nGone.esp\r\n*Only In Plugins.esp\r\n"
        );
        let l = serialize_loadorder_txt(&order);
        assert!(l.starts_with("# This file was automatically generated by Mod Organizer.\r\nSkyrim.esm\r\nUpdate.esm\r\nOff.esp\r\n"));
    }
}

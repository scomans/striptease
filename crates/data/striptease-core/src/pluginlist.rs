//! Plugin lists of a profile: `plugins.txt` (active plugins) and `loadorder.txt` (order
//! of all plugins), as MO2 writes them.
//!
//! - `plugins.txt`: one plugin per line, `*` marks an active plugin; lines starting
//!   with `#` are comments. Implicitly active masters are not listed.
//! - `loadorder.txt`: every plugin in load order, including the implicit masters.
//!
//! - `plugins.striptease.txt` (ours, only while needed): `plugins.txt` including the
//!   plugins of disabled mods, which the two files above leave out. They come back at
//!   their place and in their state once a mod provides them again.
//!
//! Both MO2 files are written the way MO2 writes them (header line, CRLF), so MO2 and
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

/// Parses `plugins.striptease.txt` (same format as `plugins.txt`).
pub fn parse_remembered(text: &str) -> Vec<PluginEntry> {
    parse_plugins_txt(text)
        .into_iter()
        .map(|(name, active)| PluginEntry {
            name,
            active,
            implicit: false,
        })
        .collect()
}

/// Adds the plugins only `remembered` has to `order`, each right behind the plugin it
/// followed there. `order` wins for everything it lists.
pub fn with_remembered(
    mut order: Vec<PluginEntry>,
    remembered: Vec<PluginEntry>,
) -> Vec<PluginEntry> {
    let mut seen: HashSet<String> = order.iter().map(|p| p.name.to_lowercase()).collect();
    // Implicit plugins load first, whatever was remembered.
    let first = order.iter().take_while(|p| p.implicit).count();
    let mut previous: Option<String> = None;
    for p in remembered {
        let key = p.name.to_lowercase();
        if seen.insert(key.clone()) {
            let at = previous
                .and_then(|k| order.iter().position(|o| o.name.to_lowercase() == k))
                .map_or(first, |i| (i + 1).max(first));
            order.insert(at, p);
        }
        previous = Some(key);
    }
    order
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

// ----- pins (PLAN Phase 9) ---------------------------------------------------------------

/// Plugins held in place, per profile: generated patches that must load last
/// (Synthesis, DynDOLOD, PGPatcher) and positions locked against moves and LOOT.
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginPins {
    /// Always at the end of their group (masters or the rest), in this order.
    #[serde(default)]
    pub last: Vec<String>,
    /// Plugins kept at a load-order index.
    #[serde(default)]
    pub locked: Vec<LockedPlugin>,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct LockedPlugin {
    pub name: String,
    pub index: u32,
}

impl PluginPins {
    pub fn is_empty(&self) -> bool {
        self.last.is_empty() && self.locked.is_empty()
    }

    fn last_rank(&self, name: &str) -> Option<usize> {
        self.last.iter().position(|n| n.eq_ignore_ascii_case(name))
    }

    fn lock_of(&self, name: &str) -> Option<u32> {
        self.locked
            .iter()
            .find(|l| l.name.eq_ignore_ascii_case(name))
            .map(|l| l.index)
    }
}

/// A plugin as the pins see it.
#[derive(Debug, Clone)]
pub struct PinItem {
    pub name: String,
    pub master: bool,
    pub implicit: bool,
}

/// Applies the pins to an order that already follows the game's grouping (implicit
/// plugins, masters, the rest). Returns the new order as indices into `items`.
///
/// Within each group: unpinned plugins keep their relative order, locked plugins go back
/// to their index (clamped to the group), and "last" plugins follow at the end of the
/// group, in the order of the list. "Last" wins over a lock. Implicit plugins never move.
pub fn apply_pins(items: &[PinItem], pins: &PluginPins) -> Vec<usize> {
    if pins.is_empty() {
        return (0..items.len()).collect();
    }
    let mut out: Vec<usize> = Vec::with_capacity(items.len());
    out.extend((0..items.len()).filter(|&i| items[i].implicit));
    for master in [true, false] {
        let group: Vec<usize> = (0..items.len())
            .filter(|&i| !items[i].implicit && items[i].master == master)
            .collect();
        let offset = out.len();
        let mut last: Vec<(usize, usize)> = Vec::new();
        let mut locked: Vec<(u32, usize)> = Vec::new();
        let mut middle: Vec<usize> = Vec::new();
        for &i in &group {
            if let Some(rank) = pins.last_rank(&items[i].name) {
                last.push((rank, i));
            } else if let Some(at) = pins.lock_of(&items[i].name) {
                locked.push((at, i));
            } else {
                middle.push(i);
            }
        }
        locked.sort();
        for (at, i) in locked {
            let at = (at as usize).saturating_sub(offset).min(middle.len());
            middle.insert(at, i);
        }
        last.sort();
        out.extend(middle);
        out.extend(last.into_iter().map(|(_, i)| i));
    }
    out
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
    fn pins_hold_plugins_in_place() {
        let item = |n: &str, master: bool, implicit: bool| PinItem {
            name: n.into(),
            master,
            implicit,
        };
        let items = vec![
            item("Skyrim.esm", true, true),
            item("A.esm", true, false),
            item("Synthesis.esp", false, false),
            item("B.esp", false, false),
            item("Locked.esp", false, false),
            item("C.esp", false, false),
            item("Occlusion.esp", false, false),
            item("D.esp", false, false),
        ];
        let names = |idx: Vec<usize>| -> Vec<&str> {
            idx.into_iter().map(|i| items[i].name.as_str()).collect()
        };
        assert_eq!(
            apply_pins(&items, &PluginPins::default()),
            (0..8).collect::<Vec<_>>()
        );
        let pins = PluginPins {
            last: vec![
                "occlusion.esp".into(),
                "Synthesis.esp".into(),
                "Gone.esp".into(),
            ],
            locked: vec![LockedPlugin {
                name: "locked.esp".into(),
                index: 2,
            }],
        };
        assert_eq!(
            names(apply_pins(&items, &pins)),
            [
                "Skyrim.esm",
                "A.esm",
                "Locked.esp",
                "B.esp",
                "C.esp",
                "D.esp",
                "Occlusion.esp",
                "Synthesis.esp"
            ]
        );
        // A lock past the end of its group stays before the "last" block; a lock inside the
        // masters is clamped to the start of the rest.
        let pins = PluginPins {
            last: vec!["Synthesis.esp".into()],
            locked: vec![
                LockedPlugin {
                    name: "B.esp".into(),
                    index: 99,
                },
                LockedPlugin {
                    name: "D.esp".into(),
                    index: 0,
                },
            ],
        };
        assert_eq!(
            names(apply_pins(&items, &pins)),
            [
                "Skyrim.esm",
                "A.esm",
                "D.esp",
                "Locked.esp",
                "C.esp",
                "Occlusion.esp",
                "B.esp",
                "Synthesis.esp"
            ]
        );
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
    fn remembered_plugins_return_to_their_place() {
        let entry = |name: &str, active: bool, implicit: bool| PluginEntry {
            name: name.into(),
            active,
            implicit,
        };
        let order = vec![
            entry("Skyrim.esm", true, true),
            entry("Update.esm", true, true),
            entry("C.esp", true, false),
            entry("a.esp", false, false),
        ];
        let remembered =
            parse_remembered("*First.esp\nSkyrim.esm\nEarly.esm\n*A.esp\n*B1.esp\nB2.esp\nC.esp\n");
        let v: Vec<(String, bool)> = with_remembered(order, remembered)
            .into_iter()
            .map(|p| (p.name, p.active))
            .collect();
        let v: Vec<(&str, bool)> = v.iter().map(|(n, a)| (n.as_str(), *a)).collect();
        assert_eq!(
            v,
            [
                ("Skyrim.esm", true),
                ("Update.esm", true),
                ("Early.esm", false),
                ("First.esp", true),
                ("C.esp", true),
                ("a.esp", false),
                ("B1.esp", true),
                ("B2.esp", false),
            ]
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

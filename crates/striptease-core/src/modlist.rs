//! Parser for MO2's `profiles/<name>/modlist.txt`.
//!
//! The file lists mods from **highest to lowest priority**: the first entry wins
//! file conflicts. Prefixes: `+` enabled, `-` disabled, `*` unmanaged (e.g. DLCs).
//! Separators are mods whose name ends in `_separator`.

use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum EntryState {
    Enabled,
    Disabled,
    Unmanaged,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModEntry {
    pub name: String,
    pub state: EntryState,
    pub is_separator: bool,
    /// 0 = lowest priority (loses every conflict). Matches MO2's displayed priority.
    pub priority: u32,
}

impl ModEntry {
    pub fn is_active(&self) -> bool {
        self.state == EntryState::Enabled && !self.is_separator
    }
}

/// Parses `modlist.txt` content and returns entries ordered from lowest to highest priority.
pub fn parse(text: &str) -> Vec<ModEntry> {
    let mut entries: Vec<ModEntry> = text
        .lines()
        .filter_map(|line| {
            let line = line.trim_end_matches('\r');
            let (state, name) = match line.chars().next()? {
                '+' => (EntryState::Enabled, &line[1..]),
                '-' => (EntryState::Disabled, &line[1..]),
                '*' => (EntryState::Unmanaged, &line[1..]),
                _ => return None, // comments and blank lines
            };
            Some(ModEntry {
                name: name.to_string(),
                state,
                is_separator: name.ends_with("_separator"),
                priority: 0,
            })
        })
        .collect();
    entries.reverse();
    for (i, e) in entries.iter_mut().enumerate() {
        e.priority = i as u32;
    }
    entries
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn orders_lowest_priority_first() {
        let list = parse(
            "# comment\n+Winner\n-Disabled\nTools_separator\n-Tools_separator\n+Loser\n*DLC: Dawnguard\n",
        );
        let names: Vec<_> = list.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(
            names,
            [
                "DLC: Dawnguard",
                "Loser",
                "Tools_separator",
                "Disabled",
                "Winner"
            ]
        );
        assert!(list[2].is_separator && !list[2].is_active());
        assert!(list[4].is_active());
        assert_eq!(list[4].priority, 4);
    }
}

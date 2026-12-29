//! Operations of a change set (PLAN 4.6.6).
//!
//! Positions are given relative to other entries, never as indices: the list may change
//! between proposing and applying, and "wins over X" stays meaningful while "priority
//! 412" does not. Mods: `winsOver` places the mods directly above X in priority (they
//! overwrite X's files), `losesTo` directly below, `intoSeparator` at the end (highest
//! priority) of a separator's block. Plugins: `loadAfter` / `loadBefore`.
//!
//! JSON form (as stored and as the MCP tools take it):
//! `{"op": "moveMods", "mods": ["A"], "winsOver": "B", "reason": "…"}`.

use serde::{Deserialize, Serialize};

use crate::textfile::{TextEdit, is_config_path};
use crate::{ChangeError, Result};

/// Where moved entries go. Exactly one field is set.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Anchor {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wins_over: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub loses_to: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub into_separator: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub load_after: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub load_before: Option<String>,
}

/// A resolved anchor.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Place<'a> {
    /// Directly behind the entry in list order (mods: higher priority; plugins: loads
    /// after).
    After(&'a str),
    /// Directly in front of the entry.
    Before(&'a str),
    /// At the end of a separator's block.
    Into(&'a str),
}

impl Anchor {
    pub fn mod_place(&self) -> Result<Place<'_>> {
        match (
            &self.wins_over,
            &self.loses_to,
            &self.into_separator,
            &self.load_after,
            &self.load_before,
        ) {
            (Some(x), None, None, None, None) => Ok(Place::After(x)),
            (None, Some(x), None, None, None) => Ok(Place::Before(x)),
            (None, None, Some(x), None, None) => Ok(Place::Into(x)),
            _ => Err(ChangeError::Invalid(
                "moveMods needs exactly one of winsOver, losesTo, intoSeparator".into(),
            )),
        }
    }

    pub fn plugin_place(&self) -> Result<Place<'_>> {
        match (
            &self.wins_over,
            &self.loses_to,
            &self.into_separator,
            &self.load_after,
            &self.load_before,
        ) {
            (None, None, None, Some(x), None) => Ok(Place::After(x)),
            (None, None, None, None, Some(x)) => Ok(Place::Before(x)),
            _ => Err(ChangeError::Invalid(
                "movePlugins needs exactly one of loadAfter, loadBefore".into(),
            )),
        }
    }
}

/// Most tags one mod gets from a single `labelMods` item.
const MAX_TAGS_PER_MOD: usize = 5;

/// What `labelMods` adds to one mod. Names, not ids: categories are looked up by name in the
/// instance's `categories.dat`, tags are free text.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LabelItem {
    #[serde(rename = "mod")]
    pub mod_name: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub categories: Vec<String>,
    /// Becomes the primary category, but only when the mod has none yet.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub primary: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
}

/// A tag as it is stored: trimmed, lower case, inner whitespace collapsed to one space.
pub fn normalize_tag(tag: &str) -> String {
    tag.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Operation {
    /// Enables or disables mods (separators and unmanaged entries are skipped).
    EnableMods {
        mods: Vec<String>,
        enabled: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    /// Moves mods (keeping their relative order) to a new place.
    MoveMods {
        mods: Vec<String>,
        #[serde(flatten)]
        to: Anchor,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    /// Activates or deactivates plugins (implicitly loaded plugins are fixed).
    ActivatePlugins {
        plugins: Vec<String>,
        active: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    /// Moves plugins in the load order. Masters stay before non-masters.
    MovePlugins {
        plugins: Vec<String>,
        #[serde(flatten)]
        to: Anchor,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    /// Adds (or replaces) the LOOT user rule of a plugin: load after the given plugins
    /// and/or belong to a LOOT group. Takes effect with the next LOOT sort.
    AddLootRule {
        plugin: String,
        #[serde(default)]
        load_after: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        group: Option<String>,
        reason: String,
    },
    /// Removes the LOOT user rule of a plugin.
    RemoveLootRule {
        plugin: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    /// Sorts the active plugins with LOOT (masterlist plus user rules).
    LootSort {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    /// Adds categories and tags to mods. Only adds: nothing a mod already has is removed or
    /// replaced, and the primary category of a mod that has one stays. Categories must exist
    /// in `categories.dat`; the AI cannot invent new ones.
    LabelMods {
        items: Vec<LabelItem>,
        reason: String,
    },
    /// Changes a text file (INI, JSON, …), or creates one with `content`. The file is in the
    /// mod `mod` (`Overwrite` for the overwrite folder), or without `mod` one of the
    /// profile's INI files. With `save_to` the mod's file stays as it is and the changed
    /// copy goes into that mod, which is created when it does not exist.
    EditFile {
        #[serde(rename = "mod", default, skip_serializing_if = "Option::is_none")]
        mod_name: Option<String>,
        /// Relative to the mod folder, `/` separated.
        path: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        edits: Vec<TextEdit>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        content: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        save_to: Option<String>,
        reason: String,
    },
    /// Installs a newer Nexus file over an installed mod (PLAN 4.6.9): the archive is
    /// downloaded before applying, the old folder goes to the trash (undo brings it
    /// back), FOMOD installers reuse the recorded choices.
    UpdateMod {
        #[serde(rename = "mod")]
        mod_name: String,
        mod_id: i64,
        file_id: i64,
        /// Version of the new file (display).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        version: Option<String>,
        /// `low`, `medium` or `high` (grouping in the preview).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        risk: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    /// Installs an archive from this computer, e.g. a plugin built from source: over the
    /// mod if it exists (the old folder goes to the trash), else as a new, enabled mod.
    InstallFile {
        #[serde(rename = "mod")]
        mod_name: String,
        /// Full path, or the name of a file in the downloads folder.
        file: String,
        /// Contents the preview was made from. Set when the change set is stored, so that
        /// only the file the user approved is installed.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        sha256: Option<String>,
        /// Version written to the mod; without it the mod keeps the one it has.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        version: Option<String>,
        reason: String,
    },
}

/// The part of the profile an [`Operation`] changes; applying a change set handles each
/// part on its own.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Part {
    /// The mod list.
    Mods,
    /// Plugin order or state (including a LOOT sort).
    Plugins,
    /// LOOT user rules.
    Rules,
    /// Categories and tags (`meta.ini` and the knowledge base).
    Labels,
    /// Text files in mods, the overwrite folder or the profile.
    Files,
    /// Downloads and installs a mod update.
    Update,
    /// Installs an archive that is already on this computer.
    Install,
}

impl Operation {
    pub fn reason(&self) -> Option<&str> {
        match self {
            Operation::EnableMods { reason, .. }
            | Operation::MoveMods { reason, .. }
            | Operation::ActivatePlugins { reason, .. }
            | Operation::MovePlugins { reason, .. }
            | Operation::RemoveLootRule { reason, .. }
            | Operation::LootSort { reason }
            | Operation::UpdateMod { reason, .. } => reason.as_deref(),
            Operation::AddLootRule { reason, .. }
            | Operation::LabelMods { reason, .. }
            | Operation::EditFile { reason, .. }
            | Operation::InstallFile { reason, .. } => Some(reason),
        }
    }

    /// The part of the profile this operation changes.
    pub fn part(&self) -> Part {
        match self {
            Operation::EnableMods { .. } | Operation::MoveMods { .. } => Part::Mods,
            Operation::ActivatePlugins { .. }
            | Operation::MovePlugins { .. }
            | Operation::LootSort { .. } => Part::Plugins,
            Operation::AddLootRule { .. } | Operation::RemoveLootRule { .. } => Part::Rules,
            Operation::LabelMods { .. } => Part::Labels,
            Operation::EditFile { .. } => Part::Files,
            Operation::UpdateMod { .. } => Part::Update,
            Operation::InstallFile { .. } => Part::Install,
        }
    }

    /// Short English description for lists and the change history.
    pub fn summary(&self) -> String {
        fn names(v: &[String]) -> String {
            match v.len() {
                0 => "nothing".into(),
                1..=3 => v.join(", "),
                n => format!("{}, … ({n})", v[..2].join(", ")),
            }
        }
        match self {
            Operation::EnableMods { mods, enabled, .. } => format!(
                "{} {}",
                if *enabled { "Enable" } else { "Disable" },
                names(mods)
            ),
            Operation::MoveMods { mods, to, .. } => match to.mod_place() {
                Ok(Place::After(x)) => format!("Move {} to win over {x}", names(mods)),
                Ok(Place::Before(x)) => format!("Move {} to lose to {x}", names(mods)),
                Ok(Place::Into(x)) => format!("Move {} into {x}", names(mods)),
                Err(_) => format!("Move {}", names(mods)),
            },
            Operation::ActivatePlugins {
                plugins, active, ..
            } => format!(
                "{} {}",
                if *active { "Activate" } else { "Deactivate" },
                names(plugins)
            ),
            Operation::MovePlugins { plugins, to, .. } => match to.plugin_place() {
                Ok(Place::After(x)) => format!("Load {} after {x}", names(plugins)),
                Ok(Place::Before(x)) => format!("Load {} before {x}", names(plugins)),
                _ => format!("Move {}", names(plugins)),
            },
            Operation::AddLootRule {
                plugin,
                load_after,
                group,
                ..
            } => {
                let mut parts = Vec::new();
                if !load_after.is_empty() {
                    parts.push(format!("after {}", names(load_after)));
                }
                if let Some(g) = group {
                    parts.push(format!("group \"{g}\""));
                }
                format!("LOOT rule: {plugin} {}", parts.join(", "))
            }
            Operation::RemoveLootRule { plugin, .. } => format!("Remove LOOT rule of {plugin}"),
            Operation::LootSort { .. } => "Sort plugins with LOOT".into(),
            Operation::LabelMods { items, .. } => {
                let mods: Vec<String> = items.iter().map(|i| i.mod_name.clone()).collect();
                format!("Label {}", names(&mods))
            }
            Operation::EditFile {
                mod_name,
                path,
                content,
                save_to,
                ..
            } => {
                let verb = if content.is_some() { "Create" } else { "Edit" };
                let of = mod_name
                    .as_ref()
                    .map_or_else(String::new, |m| format!(" of {m}"));
                let to = save_to
                    .as_ref()
                    .map_or_else(String::new, |m| format!(" in {m}"));
                format!("{verb} {path}{of}{to}")
            }
            Operation::UpdateMod {
                mod_name,
                version,
                file_id,
                ..
            } => match version.as_deref().filter(|v| !v.is_empty()) {
                Some(v) => format!("Update {mod_name} to {v}"),
                None => format!("Update {mod_name} (file {file_id})"),
            },
            Operation::InstallFile { mod_name, file, .. } => {
                let name = file.rsplit(['/', '\\']).next().unwrap_or(file);
                format!("Install {mod_name} from {name}")
            }
        }
    }

    /// Basic shape checks that need no instance.
    pub fn check(&self) -> Result<()> {
        let empty = |what: &str| Err(ChangeError::Invalid(format!("{what}: list is empty")));
        match self {
            Operation::EnableMods { mods, .. } if mods.is_empty() => empty("enableMods"),
            Operation::MoveMods { mods, .. } if mods.is_empty() => empty("moveMods"),
            Operation::MoveMods { to, .. } => to.mod_place().map(|_| ()),
            Operation::ActivatePlugins { plugins, .. } if plugins.is_empty() => {
                empty("activatePlugins")
            }
            Operation::MovePlugins { plugins, .. } if plugins.is_empty() => empty("movePlugins"),
            Operation::MovePlugins { to, .. } => to.plugin_place().map(|_| ()),
            Operation::AddLootRule {
                plugin,
                load_after,
                group,
                reason,
            } => {
                if load_after.is_empty() && group.is_none() {
                    return Err(ChangeError::Invalid(format!(
                        "addLootRule for {plugin}: give loadAfter and/or group"
                    )));
                }
                if load_after.iter().any(|a| a.eq_ignore_ascii_case(plugin)) {
                    return Err(ChangeError::Invalid(format!(
                        "addLootRule: {plugin} cannot load after itself"
                    )));
                }
                if reason.trim().is_empty() {
                    return Err(ChangeError::Invalid(format!(
                        "addLootRule for {plugin}: a reason is required"
                    )));
                }
                Ok(())
            }
            Operation::LabelMods { items, reason } => {
                let bad = |msg: String| Err(ChangeError::Invalid(format!("labelMods: {msg}")));
                if items.is_empty() {
                    return empty("labelMods");
                }
                if reason.trim().is_empty() {
                    return bad("a reason is required".into());
                }
                for i in items {
                    let m = &i.mod_name;
                    if m.trim().is_empty() {
                        return bad("an item has no mod".into());
                    }
                    let tags: std::collections::BTreeSet<String> = i
                        .tags
                        .iter()
                        .map(|t| normalize_tag(t))
                        .filter(|t| !t.is_empty())
                        .collect();
                    if i.categories.is_empty() && tags.is_empty() {
                        return bad(format!("{m}: give categories and/or tags"));
                    }
                    if tags.len() > MAX_TAGS_PER_MOD {
                        return bad(format!("{m}: at most {MAX_TAGS_PER_MOD} tags per mod"));
                    }
                    if tags
                        .iter()
                        .any(|t| t.contains(',') || t.chars().count() > 40)
                    {
                        return bad(format!(
                            "{m}: a tag has a comma or is longer than 40 characters"
                        ));
                    }
                    if let Some(p) = &i.primary
                        && !i.categories.iter().any(|c| c.eq_ignore_ascii_case(p))
                    {
                        return bad(format!("{m}: primary \"{p}\" is not in categories"));
                    }
                }
                Ok(())
            }
            Operation::UpdateMod {
                mod_name,
                mod_id,
                file_id,
                risk,
                ..
            } => {
                if mod_name.trim().is_empty() || *mod_id <= 0 || *file_id <= 0 {
                    return Err(ChangeError::Invalid(
                        "updateMod needs mod, modId and fileId".into(),
                    ));
                }
                if risk
                    .as_deref()
                    .is_some_and(|r| !matches!(r, "low" | "medium" | "high"))
                {
                    return Err(ChangeError::Invalid(format!(
                        "updateMod for {mod_name}: risk must be low, medium or high"
                    )));
                }
                Ok(())
            }
            Operation::InstallFile {
                mod_name,
                file,
                reason,
                ..
            } => {
                let bad = |msg: &str| {
                    Err(ChangeError::Invalid(format!(
                        "installFile for {mod_name}: {msg}"
                    )))
                };
                if mod_name.trim().is_empty() || file.trim().is_empty() {
                    return bad("mod and file are required");
                }
                if reason.trim().is_empty() {
                    return bad("a reason is required");
                }
                if file.contains(['/', '\\']) && !std::path::Path::new(file).is_absolute() {
                    return bad(
                        "give the full path of the file, or only the name of one in the downloads folder",
                    );
                }
                Ok(())
            }
            Operation::EditFile {
                mod_name,
                path,
                edits,
                content,
                save_to,
                reason,
            } => {
                let bad =
                    |msg: &str| Err(ChangeError::Invalid(format!("editFile for {path}: {msg}")));
                if reason.trim().is_empty() {
                    return bad("a reason is required");
                }
                if path.contains('\\') || path.split('/').any(|c| matches!(c, "" | "." | "..")) {
                    return bad(
                        "the path must be relative to the mod folder, with / between folders",
                    );
                }
                if !is_config_path(path) {
                    return bad(
                        "only text files (INI, TXT, JSON, TOML, YAML, XML, CFG) can be edited",
                    );
                }
                if path.eq_ignore_ascii_case("meta.ini") {
                    return bad("meta.ini belongs to the mod manager");
                }
                if edits.iter().any(|e| e.find.is_empty()) {
                    return bad("an edit has no text to find");
                }
                match (content.is_some(), edits.is_empty()) {
                    (true, false) | (false, true) => {
                        return bad("give edits for an existing file or content for a new one");
                    }
                    (true, true) if mod_name.is_some() == save_to.is_some() => {
                        return bad("a new file needs either mod or saveTo");
                    }
                    (false, false) if mod_name.is_none() && save_to.is_some() => {
                        return bad("saveTo needs the mod the file is in");
                    }
                    _ => {}
                }
                if mod_name.is_none() && save_to.is_none() && path.contains('/') {
                    return bad("without mod only the INI files of the profile can be edited");
                }
                Ok(())
            }
            _ => Ok(()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn label(json: &str) -> Result<()> {
        serde_json::from_str::<Operation>(json).unwrap().check()
    }

    #[test]
    fn label_mods_is_checked() {
        let ok = r#"{"op":"labelMods","reason":"r","items":[{"mod":"A","categories":["Armor"],"primary":"armor","tags":["Body Mesh","ui"]}]}"#;
        assert!(label(ok).is_ok());
        // Needs a reason, items, and something to add per item.
        assert!(
            label(r#"{"op":"labelMods","reason":" ","items":[{"mod":"A","tags":["x"]}]}"#).is_err()
        );
        assert!(label(r#"{"op":"labelMods","reason":"r","items":[]}"#).is_err());
        assert!(label(r#"{"op":"labelMods","reason":"r","items":[{"mod":"A"}]}"#).is_err());
        // Too many tags (duplicates and case do not count twice), commas, primary not listed.
        assert!(label(r#"{"op":"labelMods","reason":"r","items":[{"mod":"A","tags":["a","b","c","d","e","f"]}]}"#).is_err());
        assert!(label(r#"{"op":"labelMods","reason":"r","items":[{"mod":"A","tags":["a","A","a b","  a   b "]}]}"#).is_ok());
        assert!(
            label(r#"{"op":"labelMods","reason":"r","items":[{"mod":"A","tags":["a,b"]}]}"#)
                .is_err()
        );
        assert!(label(r#"{"op":"labelMods","reason":"r","items":[{"mod":"A","categories":["Armor"],"primary":"Weapons"}]}"#).is_err());
    }

    #[test]
    fn edit_file_is_checked() {
        let check = |rest: &str| {
            serde_json::from_str::<Operation>(&format!(
                r#"{{"op":"editFile","reason":"r",{rest}}}"#
            ))
            .unwrap()
            .check()
        };
        let edits = r#""edits":[{"find":"a=1","replace":"a=2"}]"#;
        for ok in [
            format!(r#""mod":"A","path":"SKSE/Plugins/a.ini",{edits}"#),
            format!(r#""mod":"A","saveTo":"B","path":"a.json",{edits}"#),
            format!(r#""path":"Skyrim.ini",{edits}"#),
            r#""saveTo":"B","path":"a.ini","content":"x""#.into(),
        ] {
            check(&ok).unwrap();
        }
        for bad in [
            format!(r#""mod":"A","path":"../a.ini",{edits}"#),
            format!(r#""mod":"A","path":"/etc/a.ini",{edits}"#),
            format!(r#""mod":"A","path":"b\\..\\a.ini",{edits}"#),
            format!(r#""mod":"A","path":"a.dll",{edits}"#),
            format!(r#""mod":"A","path":"meta.ini",{edits}"#),
            format!(r#""mod":"A","path":"a.ini","content":"x",{edits}"#),
            format!(r#""saveTo":"B","path":"a.ini",{edits}"#),
            format!(r#""path":"x/Skyrim.ini",{edits}"#),
            r#""mod":"A","path":"a.ini""#.into(),
            r#""path":"new.ini","content":"x""#.into(),
            r#""mod":"A","path":"a.ini","edits":[{"find":"","replace":"x"}]"#.into(),
        ] {
            assert!(check(&bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn tags_are_normalized() {
        assert_eq!(normalize_tag("  Body   MESH "), "body mesh");
        assert_eq!(normalize_tag("  "), "");
    }

    #[test]
    fn json_round_trip() {
        let json = r#"[
            {"op": "moveMods", "mods": ["A", "B"], "winsOver": "C", "reason": "A replaces C's meshes"},
            {"op": "enableMods", "mods": ["D"], "enabled": false},
            {"op": "addLootRule", "plugin": "x.esp", "loadAfter": ["y.esp"], "reason": "patch for y"},
            {"op": "lootSort"}
        ]"#;
        let ops: Vec<Operation> = serde_json::from_str(json).unwrap();
        assert_eq!(ops.len(), 4);
        for op in &ops {
            op.check().unwrap();
        }
        assert_eq!(ops[0].summary(), "Move A, B to win over C");
        assert_eq!(ops[0].reason(), Some("A replaces C's meshes"));
        let back = serde_json::to_value(&ops).unwrap();
        assert_eq!(back[0]["winsOver"], "C");
        assert!(back[0].get("losesTo").is_none());
        assert_eq!(serde_json::from_value::<Vec<Operation>>(back).unwrap(), ops);
    }

    #[test]
    fn rejects_bad_shapes() {
        let bad: Operation = serde_json::from_str(
            r#"{"op": "moveMods", "mods": ["A"], "winsOver": "B", "losesTo": "C"}"#,
        )
        .unwrap();
        assert!(bad.check().is_err());
        let bad: Operation = serde_json::from_str(
            r#"{"op": "movePlugins", "plugins": ["a.esp"], "winsOver": "b.esp"}"#,
        )
        .unwrap();
        assert!(bad.check().is_err());
        let bad: Operation =
            serde_json::from_str(r#"{"op": "addLootRule", "plugin": "a.esp", "reason": "x"}"#)
                .unwrap();
        assert!(bad.check().is_err());
        assert!(serde_json::from_str::<Operation>(r#"{"op": "deleteEverything"}"#).is_err());
        let u: Operation = serde_json::from_str(
            r#"{"op": "updateMod", "mod": "SkyUI", "modId": 12604, "fileId": 1, "version": "5.3", "risk": "low"}"#,
        )
        .unwrap();
        u.check().unwrap();
        assert_eq!(u.part(), Part::Update);
        assert_eq!(u.summary(), "Update SkyUI to 5.3");
        assert_eq!(serde_json::to_value(&u).unwrap()["mod"], "SkyUI");
        let bad: Operation = serde_json::from_str(
            r#"{"op": "updateMod", "mod": "A", "modId": 1, "fileId": 2, "risk": "huge"}"#,
        )
        .unwrap();
        assert!(bad.check().is_err());
    }

    #[test]
    fn install_file_needs_a_clear_path() {
        let op = |file: &str, reason: &str| Operation::InstallFile {
            mod_name: "My Plugin".into(),
            file: file.into(),
            sha256: None,
            version: None,
            reason: reason.into(),
        };
        let full = std::env::temp_dir().join("MyPlugin.zip");
        let good = op(&full.to_string_lossy(), "built from source");
        good.check().unwrap();
        assert_eq!(good.part(), Part::Install);
        assert_eq!(good.summary(), "Install My Plugin from MyPlugin.zip");
        op("MyPlugin.zip", "x").check().unwrap();
        assert!(op("build/MyPlugin.zip", "x").check().is_err());
        assert!(op("../MyPlugin.zip", "x").check().is_err());
        assert!(op("MyPlugin.zip", " ").check().is_err());
    }
}

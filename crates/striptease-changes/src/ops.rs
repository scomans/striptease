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
            Operation::AddLootRule { reason, .. } => Some(reason),
        }
    }

    /// Touches the mod list.
    pub fn is_mod_op(&self) -> bool {
        matches!(
            self,
            Operation::EnableMods { .. } | Operation::MoveMods { .. }
        )
    }

    /// Touches the plugin order or state (including a LOOT sort).
    pub fn is_plugin_op(&self) -> bool {
        matches!(
            self,
            Operation::ActivatePlugins { .. }
                | Operation::MovePlugins { .. }
                | Operation::LootSort { .. }
        )
    }

    /// Downloads and installs a mod update.
    pub fn is_update_op(&self) -> bool {
        matches!(self, Operation::UpdateMod { .. })
    }

    pub fn is_rule_op(&self) -> bool {
        matches!(
            self,
            Operation::AddLootRule { .. } | Operation::RemoveLootRule { .. }
        )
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
            Operation::UpdateMod {
                mod_name,
                version,
                file_id,
                ..
            } => match version.as_deref().filter(|v| !v.is_empty()) {
                Some(v) => format!("Update {mod_name} to {v}"),
                None => format!("Update {mod_name} (file {file_id})"),
            },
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
            _ => Ok(()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
        assert!(u.is_update_op() && !u.is_mod_op());
        assert_eq!(u.summary(), "Update SkyUI to 5.3");
        assert_eq!(serde_json::to_value(&u).unwrap()["mod"], "SkyUI");
        let bad: Operation = serde_json::from_str(
            r#"{"op": "updateMod", "mod": "A", "modId": 1, "fileId": 2, "risk": "huge"}"#,
        )
        .unwrap();
        assert!(bad.check().is_err());
    }
}

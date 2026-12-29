//! LOOT metadata for a profile (PLAN 4.6.4): masterlist messages, dirty plugins,
//! missing requirements and incompatibilities, evaluated with `libloot`.
//!
//! MO2 keeps plugins in mod folders, not in the game's `Data`. libloot gets:
//! - the profile folder as "local path" (it contains `plugins.txt`/`loadorder.txt` in
//!   the format libloadorder expects, just as MO2's own LOOT integration does),
//! - the active mod folders as additional data paths (highest priority first), so
//!   `file(…)` conditions see the same files the game sees,
//! - the plugin files by absolute path.
//!
//! The masterlist (and its prelude) is downloaded by the app into its config folder;
//! sorting (Phase 3) will reuse the same game handle.

use std::path::{Path, PathBuf};
use std::time::Instant;

use libloot::metadata::{Message, MessageType, select_message_content};
use libloot::{EvalMode, Game, GameType, MergeMode};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};

/// Branch of the LOOT metadata repositories matching libloot 0.29.
pub const METADATA_BRANCH: &str = "v0.29";

/// Masterlist repository name for a game (`skyrimse`, `skyrimvr`).
pub fn masterlist_repo(vr: bool) -> &'static str {
    if vr { "skyrimvr" } else { "skyrimse" }
}

/// Download URLs of the masterlist and the prelude.
pub fn masterlist_urls(vr: bool) -> (String, String) {
    (
        format!(
            "https://raw.githubusercontent.com/loot/{}/{METADATA_BRANCH}/masterlist.yaml",
            masterlist_repo(vr)
        ),
        format!("https://raw.githubusercontent.com/loot/prelude/{METADATA_BRANCH}/prelude.yaml"),
    )
}

#[derive(Debug, thiserror::Error)]
pub enum LootError {
    #[error("no masterlist at {0} (update it first)")]
    NoMasterlist(PathBuf),
    #[error("libloot: {0}")]
    Loot(String),
}

fn loot_err(e: impl std::fmt::Display) -> LootError {
    LootError::Loot(e.to_string())
}

pub struct LootInput<'a> {
    pub vr: bool,
    pub game_path: &'a Path,
    /// Files next to the game's program (executables, SKSE), also those of mods.
    pub game_files: Vec<PathBuf>,
    /// Active mod folders, highest priority first.
    pub data_paths: Vec<PathBuf>,
    /// Scratch folder for the shadow game folder (see [`prepare_shadow`]).
    pub shadow_dir: &'a Path,
    /// Active plugins in load order: (name, absolute path).
    pub plugins: Vec<(String, PathBuf)>,
    /// Plugins the game always loads first (main masters); not written to `plugins.txt`.
    pub early_plugins: Vec<String>,
    pub masterlist: &'a Path,
    pub prelude: Option<&'a Path>,
    /// LOOT userlist (`userlist.yaml` format) with the user's own rules; loaded after the
    /// masterlist when the file exists.
    pub userlist: Option<&'a Path>,
    pub language: &'a str,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub enum Severity {
    Say,
    Warn,
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LootMessage {
    pub severity: Severity,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirtyInfo {
    pub crc: String,
    pub utility: String,
    pub itm: u32,
    pub deleted_references: u32,
    pub deleted_navmeshes: u32,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LootPlugin {
    pub name: String,
    pub messages: Vec<LootMessage>,
    pub dirty: Vec<DirtyInfo>,
    /// The masterlist confirms this exact file as clean.
    pub verified_clean: bool,
    pub missing_requirements: Vec<String>,
    pub incompatibilities: Vec<String>,
    pub group: Option<String>,
    pub tags: Vec<String>,
}

impl LootPlugin {
    pub fn worst(&self) -> Option<Severity> {
        let mut worst = self.messages.iter().map(|m| m.severity).max();
        if !self.dirty.is_empty() || !self.missing_requirements.is_empty() {
            worst = worst.max(Some(Severity::Warn));
        }
        if !self.incompatibilities.is_empty() {
            worst = Some(Severity::Error);
        }
        worst
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LootReport {
    pub masterlist: String,
    pub general: Vec<LootMessage>,
    /// Plugins with at least one message, dirty entry, requirement or incompatibility.
    pub plugins: Vec<LootPlugin>,
    pub elapsed_ms: f64,
}

fn convert(messages: &[Message], language: &str) -> Vec<LootMessage> {
    messages
        .iter()
        .filter_map(|m| {
            let text = select_message_content(m.content(), language)?
                .text()
                .to_string();
            Some(LootMessage {
                severity: match m.message_type() {
                    MessageType::Say => Severity::Say,
                    MessageType::Warn => Severity::Warn,
                    MessageType::Error => Severity::Error,
                },
                text,
            })
        })
        .collect()
}

fn link(src: &Path, dst: &Path) -> std::io::Result<()> {
    if std::fs::hard_link(src, dst).is_ok() {
        return Ok(());
    }
    #[cfg(unix)]
    return std::os::unix::fs::symlink(src, dst);
    #[cfg(windows)]
    return std::os::windows::fs::symlink_file(src, dst);
}

/// Builds a shadow game folder for libloot in `dir`:
/// - `game/`: links to the files next to the game's program (executables, SKSE),
/// - `game/Data/`: links to the active plugins,
/// - `local/plugins.txt`: the active plugins in load order.
///
/// Why: libloadorder looks up every plugin in every data path (one per mod) and checks
/// each insertion against every implicitly loaded plugin (`Skyrim.ccc` lists dozens),
/// which takes seconds on a large instance. The shadow folder has all plugins in one
/// place and no `Skyrim.ccc`; Creation Club plugins are listed as active instead.
pub fn prepare_shadow(
    dir: &Path,
    game_files: &[PathBuf],
    plugins: &[(String, PathBuf)],
    early: &[String],
) -> std::io::Result<(PathBuf, PathBuf)> {
    if dir.exists() {
        std::fs::remove_dir_all(dir)?;
    }
    let game = dir.join("game");
    let data = game.join("Data");
    let local = dir.join("local");
    std::fs::create_dir_all(&data)?;
    std::fs::create_dir_all(&local)?;
    for file in game_files {
        if let Some(name) = file.file_name()
            && !name.eq_ignore_ascii_case("Skyrim.ccc")
        {
            let _ = link(file, &game.join(name));
        }
    }
    let mut list = String::new();
    for (name, src) in plugins {
        link(src, &data.join(name))?;
        if !early.iter().any(|e| e.eq_ignore_ascii_case(name)) {
            list.push('*');
            list.push_str(name);
            list.push_str("\r\n");
        }
    }
    std::fs::write(local.join("plugins.txt"), list)?;
    Ok((game, local))
}

/// Prepares a libloot game over the shadow folder with the masterlist loaded. `whole`
/// loads complete plugins (needed for sorting), otherwise only headers.
fn setup(input: &LootInput<'_>, whole: bool) -> Result<Game, LootError> {
    if !input.masterlist.is_file() {
        return Err(LootError::NoMasterlist(input.masterlist.to_path_buf()));
    }
    let game_type = if input.vr {
        GameType::SkyrimVR
    } else {
        GameType::SkyrimSE
    };
    let (shadow_game, shadow_local) = prepare_shadow(
        input.shadow_dir,
        &input.game_files,
        &input.plugins,
        &input.early_plugins,
    )
    .map_err(loot_err)?;
    let mut game =
        Game::with_local_path(game_type, &shadow_game, &shadow_local).map_err(loot_err)?;
    // Condition evaluation (`file(…)`) sees the plugins first, then the mods (highest
    // priority first), then the game's real Data folder.
    let mut data_paths = Vec::with_capacity(input.data_paths.len() + 2);
    data_paths.push(shadow_game.join("Data"));
    data_paths.extend(input.data_paths.iter().cloned());
    data_paths.push(input.game_path.join("Data"));
    game.load_current_load_order_state().map_err(loot_err)?;
    game.set_additional_data_paths(data_paths)
        .map_err(loot_err)?;
    let paths: Vec<&Path> = input.plugins.iter().map(|(_, p)| p.as_path()).collect();
    if whole {
        game.load_plugins(&paths).map_err(loot_err)?;
    } else {
        game.load_plugin_headers(&paths).map_err(loot_err)?;
    }
    {
        let db = game.database();
        let mut db = db.write().map_err(loot_err)?;
        match input.prelude.filter(|p| p.is_file()) {
            Some(prelude) => db.load_masterlist_with_prelude(input.masterlist, prelude),
            None => db.load_masterlist(input.masterlist),
        }
        .map_err(loot_err)?;
        if let Some(userlist) = input.userlist.filter(|p| p.is_file()) {
            db.load_userlist(userlist).map_err(loot_err)?;
        }
    }
    Ok(game)
}

/// A group from the masterlist (and userlist): name and the groups it loads after.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LootGroup {
    pub name: String,
    pub after: Vec<String>,
    pub description: Option<String>,
}

/// The groups defined by the masterlist and the userlist (for AI sorting rules, which may
/// only assign existing groups).
pub fn groups(input: &LootInput<'_>) -> Result<Vec<LootGroup>, LootError> {
    let empty = LootInput {
        vr: input.vr,
        game_path: input.game_path,
        game_files: Vec::new(),
        data_paths: Vec::new(),
        shadow_dir: input.shadow_dir,
        plugins: Vec::new(),
        early_plugins: input.early_plugins.clone(),
        masterlist: input.masterlist,
        prelude: input.prelude,
        userlist: input.userlist,
        language: input.language,
    };
    let game = setup(&empty, false)?;
    let db = game.database();
    let db = db.read().map_err(loot_err)?;
    Ok(db
        .groups(MergeMode::WithUserMetadata)
        .iter()
        .map(|g| LootGroup {
            name: g.name().to_string(),
            after: g.after_groups().to_vec(),
            description: g.description().map(str::to_string),
        })
        .collect())
}

/// Sorts the active plugins with LOOT (masterlist rules, groups, masters, overlapping
/// records). Returns the names in the suggested load order.
pub fn sort(input: &LootInput<'_>) -> Result<Vec<String>, LootError> {
    let game = setup(input, true)?;
    let names: Vec<&str> = input.plugins.iter().map(|(n, _)| n.as_str()).collect();
    game.sort_plugins(&names).map_err(loot_err)
}

/// Loads the masterlist and evaluates it for the active plugins.
pub fn evaluate(input: &LootInput<'_>) -> Result<LootReport, LootError> {
    let t0 = Instant::now();
    let game = setup(input, false)?;
    let db = game.database();
    // Evaluation only reads; libloot's condition cache is thread-safe.
    let db = db.read().map_err(loot_err)?;

    let general = convert(
        &db.general_messages(MergeMode::WithoutUserMetadata, EvalMode::Evaluate)
            .map_err(loot_err)?,
        input.language,
    );
    let active: std::collections::HashSet<String> = input
        .plugins
        .iter()
        .map(|(n, _)| n.to_lowercase())
        .collect();
    let is_plugin_name = |n: &str| {
        let l = n.to_lowercase();
        l.ends_with(".esp") || l.ends_with(".esm") || l.ends_with(".esl")
    };
    let present = |name: &str| -> bool {
        if is_plugin_name(name) {
            active.contains(&name.to_lowercase())
        } else {
            let escaped = name.replace('\\', "/").replace('"', "\\\"");
            db.evaluate(&format!("file(\"{escaped}\")"))
                .unwrap_or(false)
        }
    };

    let evaluated: Vec<Result<Option<LootPlugin>, LootError>> = input
        .plugins
        .par_iter()
        .map(|(name, _)| {
            let Some(meta) = db
                .plugin_metadata(name, MergeMode::WithoutUserMetadata, EvalMode::Evaluate)
                .map_err(loot_err)?
            else {
                return Ok(None);
            };
            let display = |f: &libloot::metadata::File| {
                f.display_name()
                    .map(str::to_string)
                    .unwrap_or_else(|| f.name().as_str().to_string())
            };
            let p = LootPlugin {
                name: name.clone(),
                messages: convert(meta.messages(), input.language),
                dirty: meta
                    .dirty_info()
                    .iter()
                    .map(|d| DirtyInfo {
                        crc: format!("{:08X}", d.crc()),
                        utility: d.cleaning_utility().to_string(),
                        itm: d.itm_count(),
                        deleted_references: d.deleted_reference_count(),
                        deleted_navmeshes: d.deleted_navmesh_count(),
                        detail: select_message_content(d.detail(), input.language)
                            .map(|c| c.text().to_string())
                            .unwrap_or_default(),
                    })
                    .collect(),
                verified_clean: !meta.clean_info().is_empty(),
                missing_requirements: meta
                    .requirements()
                    .iter()
                    .filter(|f| !present(f.name().as_str()))
                    .map(display)
                    .collect(),
                incompatibilities: meta
                    .incompatibilities()
                    .iter()
                    .filter(|f| present(f.name().as_str()))
                    .map(display)
                    .collect(),
                group: meta.group().map(str::to_string),
                tags: meta.tags().iter().map(|t| t.name().to_string()).collect(),
            };
            let relevant = !p.messages.is_empty()
                || !p.dirty.is_empty()
                || !p.missing_requirements.is_empty()
                || !p.incompatibilities.is_empty();
            Ok(relevant.then_some(p))
        })
        .collect();
    let mut plugins = Vec::new();
    for r in evaluated {
        if let Some(p) = r? {
            plugins.push(p);
        }
    }
    Ok(LootReport {
        masterlist: input.masterlist.display().to_string(),
        general,
        plugins,
        elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
    })
}

//! SKSE report for a set of DLLs: compatibility with the installed game and, as a
//! what-if, with a target game version (PLAN 4.6.2).

use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;

use serde::Serialize;

use crate::{PluginInfo, Refusal, RuntimeVersion, Support, analyze_many, independence};

/// A winning DLL under `SKSE/Plugins`.
#[derive(Debug, Clone)]
pub struct DllInput {
    pub mod_name: String,
    /// Path inside `Data` (e.g. `SKSE/Plugins/foo.dll`).
    pub rel_path: String,
    pub path: PathBuf,
}

/// Game-side facts the report needs.
#[derive(Debug, Clone)]
pub struct GameFacts {
    pub vr: bool,
    /// Version of `SkyrimSE.exe`/`SkyrimVR.exe`; `None` if unreadable.
    pub runtime: Option<RuntimeVersion>,
    /// Runtimes of the installed SKSE (from `skse64_*.dll`).
    pub skse_runtimes: Vec<RuntimeVersion>,
    /// Lowercase file names present under `SKSE/Plugins` (to find Address Library files).
    pub plugin_dir_files: BTreeSet<String>,
}

impl GameFacts {
    pub fn address_library_file(&self, runtime: RuntimeVersion) -> String {
        if self.vr {
            let (a, b, c, d) = (
                runtime.major(),
                runtime.minor(),
                runtime.build(),
                runtime.sub(),
            );
            format!("version-{a}-{b}-{c}-{d}.csv")
        } else {
            runtime.address_library_file()
        }
    }

    pub fn has_address_library(&self, runtime: RuntimeVersion) -> bool {
        self.plugin_dir_files
            .contains(&self.address_library_file(runtime).to_lowercase())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
pub enum SkseState {
    /// Will not load: the runtime is not supported.
    Incompatible,
    /// Version independent, but the Address Library file for the runtime is missing.
    MissingAddressLibrary,
    /// Could not be read.
    Error,
    /// Cannot be decided statically (old plugin that checks the version itself, or one that
    /// may not be able to read the Address Library format).
    Unknown,
    /// Version independent (Address Library present or signature scanning).
    VersionIndependent,
    /// The runtime is listed explicitly.
    Compatible,
    /// Not an SKSE plugin (helper library).
    NotAPlugin,
}

impl SkseState {
    /// Problems that stop the plugin from working.
    pub fn is_broken(self) -> bool {
        matches!(
            self,
            Self::Incompatible | Self::MissingAddressLibrary | Self::Error
        )
    }
}

/// Decides how a plugin fares on `runtime`.
pub fn state_for(info: &PluginInfo, runtime: RuntimeVersion, vr: bool, has_al: bool) -> SkseState {
    match info {
        PluginInfo::NotAPlugin => SkseState::NotAPlugin,
        // SE (pre-AE) and VR plugins check the version inside SKSEPlugin_Query.
        PluginInfo::LegacyQueryOnly if vr || runtime < RuntimeVersion::FIRST_AE => {
            SkseState::Unknown
        }
        PluginInfo::LegacyQueryOnly => SkseState::Incompatible,
        PluginInfo::Versioned { has_query, .. } if vr || runtime < RuntimeVersion::FIRST_AE => {
            if *has_query {
                SkseState::Unknown
            } else {
                SkseState::Incompatible
            }
        }
        PluginInfo::Versioned {
            data, build_time, ..
        } => match data.check(*build_time, runtime) {
            Err(_) => SkseState::Incompatible,
            Ok(_) if data.uses_address_library() && !has_al => SkseState::MissingAddressLibrary,
            Ok(Support::UnprovenAddressLibraryFormat) => SkseState::Unknown,
            Ok(Support::Independent) => SkseState::VersionIndependent,
            Ok(Support::Listed) => SkseState::Compatible,
        },
    }
}

/// SKSE's check of a plugin; `None` where SKSE does not look at version data.
fn checked(
    info: &PluginInfo,
    runtime: RuntimeVersion,
    vr: bool,
) -> Option<Result<Support, Refusal>> {
    match info {
        PluginInfo::Versioned {
            data, build_time, ..
        } if !vr && runtime >= RuntimeVersion::FIRST_AE => Some(data.check(*build_time, runtime)),
        _ => None,
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkseDll {
    pub name: String,
    #[serde(rename = "mod")]
    pub mod_name: String,
    pub file: String,
    pub state: SkseState,
    /// State on the what-if target (if one was given).
    pub target_state: Option<SkseState>,
    /// `versioned`, `legacy` or `helper`.
    pub kind: &'static str,
    pub author: String,
    pub plugin_version: Option<String>,
    pub uses_address_library: bool,
    pub signature_scanning: bool,
    pub compatible_versions: Vec<String>,
    pub error: Option<String>,
    /// Why the plugin does not load (or might not) on the installed game, for people.
    pub reason: Option<String>,
    /// The same for the what-if target.
    pub target_reason: Option<String>,
}

/// A what-if target game version.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetInfo {
    pub runtime: String,
    /// The synthetic "next, unknown" version that no plugin lists yet.
    pub unknown_future: bool,
    pub address_library_file: String,
    pub address_library_present: bool,
    pub skse_installed: bool,
}

/// Mods whose plugins break (on the target).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BreakingMod {
    #[serde(rename = "mod")]
    pub mod_name: String,
    pub dlls: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkseReport {
    pub vr: bool,
    pub game_runtime: Option<String>,
    pub skse_runtimes: Vec<String>,
    pub skse_matches_game: bool,
    pub address_library_file: Option<String>,
    pub address_library_present: bool,
    pub counts: BTreeMap<SkseState, u32>,
    /// Mods with a broken plugin on the installed game.
    pub broken_mods: Vec<BreakingMod>,
    pub target: Option<TargetInfo>,
    pub target_counts: BTreeMap<SkseState, u32>,
    /// Mods that work now but break on the target.
    pub breaking_mods: Vec<BreakingMod>,
    /// Versions worth offering as what-if targets (newest first).
    pub candidate_targets: Vec<String>,
    /// Address Library files found for other game versions (hint: the game was updated).
    pub other_address_libraries: Vec<String>,
    /// Plain-language findings about the setup as a whole, most important first.
    pub notes: Vec<String>,
    pub dlls: Vec<SkseDll>,
}

/// The target used for "the next update": one build after the current runtime, which no
/// plugin can list yet and for which no Address Library exists.
pub fn next_unknown(runtime: RuntimeVersion) -> RuntimeVersion {
    RuntimeVersion::new(runtime.major(), runtime.minor(), runtime.build() + 1, 0)
}

/// Parses `1.6.1170`, `1.6.1170.0` or `next`.
pub fn parse_target(text: &str, current: Option<RuntimeVersion>) -> Option<(RuntimeVersion, bool)> {
    let text = text.trim();
    if text.eq_ignore_ascii_case("next") {
        return current.map(|c| (next_unknown(c), true));
    }
    let parts: Vec<u32> = text
        .split('.')
        .map(|p| p.parse().ok())
        .collect::<Option<_>>()?;
    match parts.as_slice() {
        [a, b, c] | [a, b, c, 0] => Some((RuntimeVersion::new(*a, *b, *c, 0), false)),
        [a, b, c, d] => Some((RuntimeVersion::new(*a, *b, *c, *d), false)),
        _ => None,
    }
}

fn breaking(dlls: &[SkseDll], pred: impl Fn(&SkseDll) -> bool) -> Vec<BreakingMod> {
    let mut by_mod: BTreeMap<&str, Vec<String>> = BTreeMap::new();
    for d in dlls.iter().filter(|d| pred(d)) {
        by_mod.entry(&d.mod_name).or_default().push(d.name.clone());
    }
    by_mod
        .into_iter()
        .map(|(m, dlls)| BreakingMod {
            mod_name: m.to_string(),
            dlls,
        })
        .collect()
}

/// Analyzed DLLs, reusable for several targets.
pub struct AnalyzedDlls {
    pub inputs: Vec<DllInput>,
    pub infos: Vec<Result<PluginInfo, String>>,
}

impl AnalyzedDlls {
    pub fn new(inputs: Vec<DllInput>) -> Self {
        let paths: Vec<PathBuf> = inputs.iter().map(|d| d.path.clone()).collect();
        let infos = analyze_many(&paths)
            .into_iter()
            .map(|r| r.map_err(|e| e.to_string()))
            .collect();
        Self { inputs, infos }
    }

    /// Builds the report; `target` is the what-if version (and whether it is the
    /// synthetic "next" version).
    pub fn report(&self, facts: &GameFacts, target: Option<(RuntimeVersion, bool)>) -> SkseReport {
        let runtime = facts.runtime;
        let has_al = runtime.is_some_and(|r| facts.has_address_library(r));
        let target_info = target.map(|(t, unknown_future)| TargetInfo {
            runtime: t.to_string(),
            unknown_future,
            address_library_file: facts.address_library_file(t),
            address_library_present: !unknown_future && facts.has_address_library(t),
            skse_installed: facts.skse_runtimes.contains(&t),
        });
        let target_al = target_info
            .as_ref()
            .is_some_and(|t| t.address_library_present);

        let mut candidates: BTreeSet<RuntimeVersion> =
            facts.skse_runtimes.iter().copied().collect();
        let mut dlls = Vec::with_capacity(self.inputs.len());
        for (input, info) in self.inputs.iter().zip(&self.infos) {
            let file_name = input
                .rel_path
                .rsplit('/')
                .next()
                .unwrap_or(&input.rel_path)
                .to_string();
            let mut dll = SkseDll {
                name: file_name.clone(),
                mod_name: input.mod_name.clone(),
                file: input.rel_path.clone(),
                state: SkseState::Error,
                target_state: target.map(|_| SkseState::Error),
                kind: "helper",
                author: String::new(),
                plugin_version: None,
                uses_address_library: false,
                signature_scanning: false,
                compatible_versions: Vec::new(),
                error: None,
                reason: None,
                target_reason: None,
            };
            match info {
                Ok(info) => {
                    dll.state = runtime
                        .map_or(SkseState::Unknown, |r| state_for(info, r, facts.vr, has_al));
                    dll.target_state = target.map(|(t, _)| state_for(info, t, facts.vr, target_al));
                    match info {
                        PluginInfo::Versioned { data, .. } => {
                            dll.kind = "versioned";
                            if !data.name.is_empty() {
                                dll.name = data.name.clone();
                            }
                            dll.author = data.author.clone();
                            let v = RuntimeVersion(data.plugin_version);
                            dll.plugin_version =
                                Some(format!("{}.{}.{}", v.major(), v.minor(), v.build()));
                            dll.uses_address_library = data.uses_address_library();
                            dll.signature_scanning =
                                data.version_independence & independence::SIGNATURES != 0;
                            dll.compatible_versions = data
                                .compatible_versions
                                .iter()
                                .map(ToString::to_string)
                                .collect();
                            candidates.extend(data.compatible_versions.iter().copied());
                        }
                        PluginInfo::LegacyQueryOnly => dll.kind = "legacy",
                        PluginInfo::NotAPlugin => dll.kind = "helper",
                    }
                }
                Err(e) => dll.error = Some(e.clone()),
            }
            if let Some(r) = runtime {
                dll.reason = explain(&dll, info.as_ref().ok(), dll.state, r, facts, false);
            }
            if let (Some((t, future)), Some(state)) = (target, dll.target_state) {
                dll.target_reason = explain(&dll, info.as_ref().ok(), state, t, facts, future);
            }
            dlls.push(dll);
        }
        dlls.sort_by(|a, b| {
            a.state
                .cmp(&b.state)
                .then_with(|| a.mod_name.cmp(&b.mod_name))
        });

        let mut counts = BTreeMap::new();
        let mut target_counts = BTreeMap::new();
        for d in &dlls {
            *counts.entry(d.state).or_insert(0) += 1;
            if let Some(t) = d.target_state {
                *target_counts.entry(t).or_insert(0) += 1;
            }
        }
        if let Some(r) = runtime {
            candidates.insert(r);
        }
        // Some plugins declare nonsense versions; only Skyrim 1.x runtimes are targets.
        candidates.retain(|v| v.major() == 1 && (4..=9).contains(&v.minor()));
        // Pre-AE and AE runtimes are both plausible targets; keep the newest dozen.
        let mut candidate_targets: Vec<String> = candidates
            .iter()
            .rev()
            .take(12)
            .map(ToString::to_string)
            .collect();
        if runtime.is_some() {
            candidate_targets.insert(0, "next".to_string());
        }
        let other_address_libraries: Vec<RuntimeVersion> = facts
            .plugin_dir_files
            .iter()
            .filter_map(|f| parse_address_library_file(f))
            .filter(|v| Some(*v) != runtime)
            .collect();
        let notes = runtime
            .map(|r| {
                let old_format = self
                    .infos
                    .iter()
                    .flatten()
                    .filter(|i| {
                        checked(i, r, facts.vr) == Some(Err(Refusal::OldAddressLibraryFormat))
                    })
                    .count() as u32;
                setup_notes(
                    r,
                    facts,
                    has_al,
                    &other_address_libraries,
                    &counts,
                    old_format,
                )
            })
            .unwrap_or_else(|| {
                vec!["The game version could not be read from the executable.".into()]
            });
        SkseReport {
            vr: facts.vr,
            game_runtime: runtime.map(|r| r.to_string()),
            skse_runtimes: facts
                .skse_runtimes
                .iter()
                .map(ToString::to_string)
                .collect(),
            skse_matches_game: runtime.is_some_and(|r| facts.skse_runtimes.contains(&r)),
            address_library_file: runtime.map(|r| facts.address_library_file(r)),
            address_library_present: has_al,
            broken_mods: breaking(&dlls, |d| d.state.is_broken()),
            breaking_mods: breaking(&dlls, |d| {
                !d.state.is_broken() && d.target_state.is_some_and(SkseState::is_broken)
            }),
            counts,
            target: target_info,
            target_counts,
            candidate_targets,
            other_address_libraries: other_address_libraries
                .iter()
                .map(ToString::to_string)
                .collect(),
            notes,
            dlls,
        }
    }
}

/// Game version of an Address Library file name (`versionlib-1-6-1170-0.bin`,
/// `version-1-6-1170-0.bin`, VR `version-1-4-15-0.csv`).
fn parse_address_library_file(name: &str) -> Option<RuntimeVersion> {
    let stem = name
        .strip_prefix("versionlib-")
        .or_else(|| name.strip_prefix("version-"))?;
    let stem = stem
        .strip_suffix(".bin")
        .or_else(|| stem.strip_suffix(".csv"))?;
    let n: Vec<u32> = stem
        .split('-')
        .map(str::parse)
        .collect::<Result<_, _>>()
        .ok()?;
    match n[..] {
        [a, b, c, d] if a == 1 => Some(RuntimeVersion::new(a, b, c, d)),
        _ => None,
    }
}

fn list_versions(versions: &[String]) -> String {
    const MAX: usize = 4;
    let mut shown: Vec<&str> = versions
        .iter()
        .rev()
        .take(MAX)
        .map(String::as_str)
        .collect();
    shown.reverse();
    let more = versions.len().saturating_sub(MAX);
    if more > 0 {
        format!("{} (and {more} older)", shown.join(", "))
    } else {
        shown.join(", ")
    }
}

/// Plain-language reason for a plugin's state on `runtime` (`None` = nothing to say).
fn explain(
    dll: &SkseDll,
    info: Option<&PluginInfo>,
    state: SkseState,
    runtime: RuntimeVersion,
    facts: &GameFacts,
    future: bool,
) -> Option<String> {
    // The "next update" runtime is synthetic: never show it as if it were a real version.
    let (game, new_version) = if future {
        (
            "the next game update (hypothetical)".to_string(),
            "the new version".to_string(),
        )
    } else {
        (format!("game version {runtime}"), runtime.to_string())
    };
    let check = info.and_then(|i| checked(i, runtime, facts.vr));
    let refused = check.and_then(Result::err);
    let unproven = check == Some(Ok(Support::UnprovenAddressLibraryFormat));
    match state {
        SkseState::Incompatible => Some(match info {
            _ if refused == Some(Refusal::OldAddressLibraryFormat) => format!(
                "Declares itself version independent, but was built before the Address Library \
                 changed its format with game version {}. SKSE refuses it on {game} (\"must be \
                 recompiled for new address library\"). Needs an update of the mod; a newer \
                 Address Library does not help.",
                RuntimeVersion::ADDRESS_LIBRARY_V5
            ),
            _ if refused == Some(Refusal::OldStructLayout) => format!(
                "Declares itself version independent, but only for game versions before {}, \
                 which changed the layout of game structures. SKSE refuses it on {game}. Needs \
                 an update of the mod.",
                RuntimeVersion::NEW_STRUCT_LAYOUT
            ),
            _ if refused == Some(Refusal::UnknownIndependence) => {
                "Declares a kind of version independence that SKSE does not know, so SKSE \
                 refuses it."
                    .to_string()
            }
            Some(PluginInfo::LegacyQueryOnly) => format!(
                "Old SE-era plugin (only SKSEPlugin_Query, no version data). Since Skyrim 1.6 \
                 (AE) SKSE loads only plugins with version data, so it cannot load on {game}. \
                 Needs an AE build of the mod."
            ),
            Some(PluginInfo::Versioned { data, .. })
                if !facts.vr
                    && runtime < RuntimeVersion::FIRST_AE
                    && !data.compatible_versions.is_empty()
                    && data
                        .compatible_versions
                        .iter()
                        .all(|v| *v >= RuntimeVersion::FIRST_AE) =>
            {
                format!(
                    "Built for Skyrim AE (1.6 or newer); {game} is older (SE). Use the SE build of the mod."
                )
            }
            _ if !dll.compatible_versions.is_empty() => format!(
                "Built only for game version {}, not for {game}. It checks the exact version, \
                 so it needs an update of the mod for {new_version} (or the game on a listed version).",
                list_versions(&dll.compatible_versions)
            ),
            _ => format!("Does not declare support for {game}."),
        }),
        SkseState::MissingAddressLibrary => Some(if future {
            "Version independent through the Address Library. After the update it works again \
                 once the Address Library is updated for the new version."
                .to_string()
        } else {
            let file = facts.address_library_file(runtime);
            let update = if unproven {
                "whether the plugin itself can read it cannot be told from the DLL"
            } else {
                "the plugin itself needs no update"
            };
            format!(
                "Version independent through the Address Library, but {file} (Address Library \
                     for {runtime}) is not installed. Install \"Address Library for SKSE Plugins\" \
                     for {runtime}; {update}."
            )
        }),
        SkseState::Error => Some(format!(
            "The DLL could not be read: {}",
            dll.error.as_deref().unwrap_or("unknown error")
        )),
        SkseState::Unknown if unproven => Some(format!(
            "SKSE loads it, but the DLL does not declare that it can read the Address Library \
             format used since game version {}. Builds with an older CommonLib cannot and fail \
             when the game starts. If that happens, the mod needs an update.",
            RuntimeVersion::ADDRESS_LIBRARY_V5
        )),
        SkseState::Unknown => Some(
            "Older plugin that checks the game version itself when the game starts; \
             this cannot be decided without starting the game."
                .into(),
        ),
        _ => None,
    }
}

/// Findings about the setup as a whole (SKSE build, Address Library, likely update).
fn setup_notes(
    runtime: RuntimeVersion,
    facts: &GameFacts,
    has_al: bool,
    other_al: &[RuntimeVersion],
    counts: &BTreeMap<SkseState, u32>,
    old_format: u32,
) -> Vec<String> {
    let mut notes = Vec::new();
    // Only an update leaves the previous version's Address Library without the current one.
    let previous = other_al.iter().copied().filter(|v| *v < runtime).max();
    if let Some(prev) = previous.filter(|_| !has_al) {
        notes.push(format!(
            "The Address Library for {prev} is installed, but the game is {runtime}: the game was \
             most likely updated from {prev} to {runtime}. Plugins built for {prev} need SKSE, the \
             Address Library and, if they pin exact versions, mod updates for {runtime} - or the \
             game back on {prev}."
        ));
    }
    if facts.skse_runtimes.is_empty() {
        notes.push("SKSE is not installed, neither in the game folder nor as an active mod: no SKSE plugin loads.".into());
    } else if !facts.skse_runtimes.contains(&runtime) {
        let skse: Vec<String> = facts
            .skse_runtimes
            .iter()
            .map(ToString::to_string)
            .collect();
        notes.push(format!(
            "SKSE is installed for {} but the game is {runtime}. SKSE does not start, so no SKSE \
             plugin loads at all, whatever its state below. Install the SKSE build for {runtime} \
             (skse.silverlock.org) once it is released, or downgrade the game.",
            skse.join(", ")
        ));
    }
    let waiting = counts
        .get(&SkseState::MissingAddressLibrary)
        .copied()
        .unwrap_or(0);
    if !has_al && waiting > 0 {
        notes.push(format!(
            "{waiting} plugins only wait for the Address Library for {runtime} ({}). It is usually \
             released a few days after SKSE for a new game version; these plugins usually need no update themselves.",
            facts.address_library_file(runtime)
        ));
    }
    if old_format > 0 {
        notes.push(format!(
            "{old_format} plugins call themselves version independent but cannot read the Address \
             Library format used since game version {}. They need updates of their mods.",
            RuntimeVersion::ADDRESS_LIBRARY_V5
        ));
    }
    let pinned = counts
        .get(&SkseState::Incompatible)
        .map_or(0, |n| n - old_format);
    if pinned > 0 {
        notes.push(format!(
            "{pinned} plugins are built for other game versions and need updates of their mods \
             (or the game on a version they list)."
        ));
    }
    notes
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::VersionData;

    const INDEPENDENT: u32 = independence::ADDRESS_LIBRARY_POST_AE | independence::STRUCTS_POST_629;

    fn versioned(independence: u32, versions: &[RuntimeVersion], has_query: bool) -> PluginInfo {
        PluginInfo::Versioned {
            has_query,
            build_time: 1_700_000_000,
            data: VersionData {
                data_version: 1,
                plugin_version: RuntimeVersion::new(1, 2, 3, 0).0,
                name: "Test".into(),
                author: String::new(),
                support_email: String::new(),
                version_independence_ex: 0,
                version_independence: independence,
                compatible_versions: versions.to_vec(),
                se_version_required: 0,
            },
        }
    }

    #[test]
    fn explains_an_updated_game() {
        let old = RuntimeVersion::new(1, 6, 1170, 0);
        let cur = RuntimeVersion::new(1, 7, 104, 0);
        let facts = GameFacts {
            vr: false,
            runtime: Some(cur),
            skse_runtimes: vec![old],
            plugin_dir_files: ["versionlib-1-6-1170-0.bin".to_string()].into(),
        };
        let mut current_format = versioned(INDEPENDENT, &[], false);
        if let PluginInfo::Versioned { build_time, .. } = &mut current_format {
            *build_time = 1_760_000_000;
        }
        let dlls = AnalyzedDlls {
            inputs: ["Pinned", "Independent", "OldFormat"]
                .iter()
                .map(|m| DllInput {
                    mod_name: m.to_string(),
                    rel_path: format!("SKSE/Plugins/{m}.dll"),
                    path: PathBuf::new(),
                })
                .collect(),
            infos: vec![
                Ok(versioned(0, &[old], false)),
                Ok(current_format),
                Ok(versioned(INDEPENDENT, &[], false)),
            ],
        };
        let r = dlls.report(&facts, None);
        assert_eq!(r.other_address_libraries, ["1.6.1170"]);
        assert!(r.notes[0].contains("updated from 1.6.1170 to 1.7.104"));
        assert!(r.notes[1].contains("SKSE does not start"));
        let reason = |m: &str| {
            r.dlls
                .iter()
                .find(|d| d.mod_name == m)
                .and_then(|d| d.reason.clone())
                .unwrap()
        };
        assert!(reason("Pinned").contains("Built only for game version 1.6.1170"));
        assert!(reason("Independent").contains("versionlib-1-7-104-0.bin"));
        // An old build stays broken whether or not the Address Library is installed.
        assert!(reason("OldFormat").contains("must be recompiled"));
        assert_eq!(r.counts[&SkseState::Incompatible], 2);
        assert_eq!(r.counts[&SkseState::MissingAddressLibrary], 1);
        assert!(r.notes.iter().any(|n| n.starts_with("1 plugins call")));
    }

    #[test]
    fn newer_build_without_the_v5_flag_is_unknown() {
        let cur = RuntimeVersion::new(1, 7, 104, 0);
        let facts = GameFacts {
            vr: false,
            runtime: Some(cur),
            skse_runtimes: vec![cur],
            plugin_dir_files: ["versionlib-1-7-104-0.bin".to_string()].into(),
        };
        let mut info = versioned(INDEPENDENT, &[], true);
        if let PluginInfo::Versioned { build_time, .. } = &mut info {
            *build_time = 1_766_282_192;
        }
        let dlls = AnalyzedDlls {
            inputs: vec![DllInput {
                mod_name: "Asset Doctor".into(),
                rel_path: "SKSE/Plugins/AssetDoctor.dll".into(),
                path: PathBuf::new(),
            }],
            infos: vec![Ok(info)],
        };
        let r = dlls.report(&facts, None);
        assert_eq!(r.dlls[0].state, SkseState::Unknown);
        let reason = r.dlls[0].reason.as_deref().unwrap();
        assert!(reason.contains("does not declare that it can read"));
        assert!(r.broken_mods.is_empty());
    }

    #[test]
    fn what_if_next_update() {
        let cur = RuntimeVersion::new(1, 6, 1170, 0);
        let facts = GameFacts {
            vr: false,
            runtime: Some(cur),
            skse_runtimes: vec![cur],
            plugin_dir_files: ["versionlib-1-6-1170-0.bin".to_string()].into(),
        };
        let dlls = AnalyzedDlls {
            inputs: ["Pinned", "Independent", "Old"]
                .iter()
                .map(|m| DllInput {
                    mod_name: m.to_string(),
                    rel_path: format!("SKSE/Plugins/{m}.dll"),
                    path: PathBuf::new(),
                })
                .collect(),
            infos: vec![
                Ok(versioned(0, &[cur], false)),
                Ok(versioned(INDEPENDENT, &[], false)),
                Ok(PluginInfo::LegacyQueryOnly),
            ],
        };
        let next = parse_target("next", Some(cur)).unwrap();
        assert_eq!(next, (RuntimeVersion::new(1, 6, 1171, 0), true));
        let r = dlls.report(&facts, Some(next));
        assert_eq!(
            r.broken_mods.len(),
            1,
            "the legacy plugin is broken already"
        );
        let breaking: Vec<&str> = r
            .breaking_mods
            .iter()
            .map(|m| m.mod_name.as_str())
            .collect();
        // Pinned breaks (version not listed); Independent needs a new Address Library.
        assert_eq!(breaking, ["Independent", "Pinned"]);
        assert!(!r.target.as_ref().unwrap().address_library_present);
        assert_eq!(r.candidate_targets[0], "next");
        assert_eq!(
            parse_target("1.6.640", None),
            Some((RuntimeVersion::new(1, 6, 640, 0), false))
        );
        assert_eq!(parse_target("x", None), None);
    }

    #[test]
    fn vr_and_pre_ae_rules() {
        let vr = RuntimeVersion::new(1, 4, 15, 0);
        assert_eq!(
            state_for(&PluginInfo::LegacyQueryOnly, vr, true, false),
            SkseState::Unknown
        );
        assert_eq!(
            state_for(&versioned(0, &[], false), vr, true, false),
            SkseState::Incompatible
        );
        assert_eq!(
            state_for(&versioned(0, &[], true), vr, true, false),
            SkseState::Unknown
        );
        let se = RuntimeVersion::new(1, 5, 97, 0);
        assert_eq!(
            state_for(&PluginInfo::LegacyQueryOnly, se, false, true),
            SkseState::Unknown
        );
    }
}

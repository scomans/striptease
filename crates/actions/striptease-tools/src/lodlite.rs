//! lodlite (EasyLod): builds distant LOD from the load order, only what changed.
//!
//! Its command line program reads the instance itself (mod list, plugins, archives), so
//! it runs without the deployment, and it needs its earlier output to know what changed:
//! it writes straight into its output mod.

use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::Params;

pub const TOOL_ID: &str = "lodlite";
pub const OUTPUT_MOD: &str = "lodlite - Output";
/// The SKSE plugin that shows what the build prepared, relative to `Data`.
pub const RUNTIME_DLL: &str = "SKSE/Plugins/lodlite.dll";
/// Plugins of other LOD generators; their objects would be drawn as well.
pub const RIVAL_PLUGINS: &[&str] = &["DynDOLOD.esm", "DynDOLOD.esp", "Occlusion.esp"];

/// Folders of the instance a build reads. All of them are passed: lodlite reads
/// `ModOrganizer.ini`, but does not know its `base_directory`.
#[derive(Debug, Clone)]
pub struct Setup {
    pub instance: PathBuf,
    pub profile: String,
    pub profile_dir: PathBuf,
    pub mods_dir: PathBuf,
    pub overwrite_dir: PathBuf,
    /// The `Skyrim.ini` the game uses (the profile's or the one in My Games).
    pub skyrim_ini: Option<PathBuf>,
}

/// Arguments of a build of all worlds into `output`.
pub fn build_args(
    program: &Path,
    data_dir: &Path,
    output: &Path,
    setup: &Setup,
    params: &Params,
    tool_path: impl Fn(&Path) -> String,
) -> Vec<String> {
    let mut args: Vec<String> = ["world", "--world", "all", "--profile", &setup.profile]
        .map(String::from)
        .to_vec();
    let mut path = |name: &str, p: &Path| args.extend([name.to_string(), tool_path(p)]);
    path("--instance", &setup.instance);
    path("--profile-dir", &setup.profile_dir);
    path("--mods", &setup.mods_dir);
    path("--overwrite", &setup.overwrite_dir);
    path("--game", data_dir.parent().unwrap_or(data_dir));
    path("--data", data_dir);
    if let Some(ini) = &setup.skyrim_ini {
        path("--skyrim-ini", ini);
    }
    if let Some(dir) = program.parent() {
        path("--cache", &dir.join("cache").join("trees"));
    }
    path("--out", output);
    let mut option = |name: &str, value: &str| args.extend([name.into(), value.into()]);
    if params.flag("mapLod") {
        option("--map-lod32", "1");
    }
    if params.flag("skipSeasons") {
        option("--seasons", "0");
    }
    if let Some(worlds) = params.string("excludeWorlds") {
        option("--exclude-worlds", &worlds);
    }
    if params.flag("force") {
        option("--force", "1");
    }
    args
}

/// What lodlite's output says about a build, while it runs and afterwards.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildReport {
    /// Worlds with LOD in this load order (0 = not known yet).
    pub worlds: usize,
    /// Worlds that were built, including the current one.
    pub built: usize,
    pub up_to_date: usize,
    /// The world that was started last.
    pub current: Option<String>,
    /// Tree models no LOD could be made for.
    pub failed_models: Vec<String>,
}

/// Reads lodlite's output so far.
pub fn parse_output(text: &str) -> BuildReport {
    let mut r = BuildReport::default();
    for line in text.lines().map(str::trim_end) {
        if let Some(rest) = line.strip_prefix("worlds with LOD: ") {
            r.worlds = rest
                .split(':')
                .next()
                .and_then(|n| n.trim().parse().ok())
                .unwrap_or(0);
        } else if let Some(rest) = line.strip_prefix("--- ") {
            r.built += 1;
            r.current = Some(rest.split(" (").next().unwrap_or(rest).to_string());
        } else if line.contains(": up to date") {
            r.up_to_date += 1;
        } else if let Some(model) = line.trim_start().strip_prefix("no impostor for ") {
            r.failed_models.push(model.to_string());
        }
    }
    r
}

/// Why a build failed, in lodlite's words: its last error, or worlds it did not find.
pub fn failure(text: &str) -> Option<String> {
    text.lines().map(str::trim).rev().find_map(|l| {
        let missing = l.contains(" worlds, ") && !l.contains(", 0 not found");
        l.strip_prefix("error: ")
            .or(missing.then_some(l))
            .map(String::from)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_a_build_and_an_unchanged_run() {
        let built = parse_output(
            "worlds with LOD: 2: Tamriel, Sovngarde\r\n\
             rebuilding 1 of 2 worlds (Tamriel: no completed build record); loading load order...\r\n\
             --- Tamriel (no completed build record)\r\n\
             Sovngarde: up to date, same inputs as the last build (--force 1 builds anyway); 0.0 s\r\n\
             tree impostors: 5 baked (2.0 s), 0 from cache, 0 removed by a mod (empty model), 1 failed\r\n\
             \x20 no impostor for meshes\\a\\tree02.nif\r\n",
        );
        assert_eq!(
            built,
            BuildReport {
                worlds: 2,
                built: 1,
                up_to_date: 1,
                current: Some("Tamriel".into()),
                failed_models: vec!["meshes\\a\\tree02.nif".into()],
            }
        );
        assert_eq!(
            parse_output("ntsync: up and running.\n"),
            BuildReport::default()
        );
    }

    #[test]
    fn a_stopped_build_gives_no_reason() {
        assert_eq!(
            failure("a\r\nerror: no gamePath\r\nb\r\n").as_deref(),
            Some("no gamePath")
        );
        let missing = "1 worlds, 1 not found; 0.1 s";
        assert_eq!(failure(missing).as_deref(), Some(missing));
        assert_eq!(failure("16 worlds, 0 not found; 9 s"), None);
        assert_eq!(failure("Tamriel: run total 368.3 s\n"), None);
    }
}

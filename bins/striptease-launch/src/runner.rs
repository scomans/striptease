//! Runner abstraction (PLAN 4.3 step 4): how a Windows program of the instance is run
//! on Linux, depending on where the game came from.
//!
//! - Steam/Proton: the Proton Steam uses for the game (`CompatToolMapping` in
//!   `config.vdf`; our own `striptease_*` entries resolve to the Proton they wrap), else
//!   the newest installed one. With `umu-run` on the PATH it is preferred, because it
//!   brings the Steam Linux Runtime along.
//! - Heroic: `umu-run` for Proton builds, the Wine binary otherwise.
//! - Lutris: the Wine build named in the game's YAML (`runners/wine/<version>`).
//! - Manual: the configured Wine/Proton binary.
//! - Bottles: not supported yet (the overlay mount is not visible inside Flatpak).

use std::fs;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use striptease_game::{GameInstall, Runner};

use super::home;
use super::steam::{find_protons, steam_root};

/// What to execute inside the namespace.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunPlan {
    pub program: Vec<String>,
    pub env: Vec<(String, String)>,
}

/// How Proton starts the program.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Start {
    /// Like Steam starts a game (through Proton's `steam.exe`, which drops the output of
    /// console programs).
    Program,
    /// A console program whose output is read: directly in the prefix.
    Console,
}

impl Start {
    fn proton_verb(self) -> &'static str {
        match self {
            Start::Program => "run",
            Start::Console => "runinprefix",
        }
    }
}

fn which(name: &str) -> Option<PathBuf> {
    std::env::var_os("PATH").and_then(|paths| {
        std::env::split_paths(&paths)
            .map(|p| p.join(name))
            .find(|p| p.is_file())
    })
}

/// The `name` of a Steam app's compatibility tool from `config/config.vdf`.
fn compat_tool_name(config_vdf: &str, appid: u32) -> Option<String> {
    let start = config_vdf.find("\"CompatToolMapping\"")?;
    let rest = &config_vdf[start..];
    let key = format!("\"{appid}\"");
    let app = rest.find(&key)?;
    let block = &rest[app..];
    let end = block.find('}').unwrap_or(block.len());
    block[..end].lines().find_map(|l| {
        let parts: Vec<&str> = l.split('"').collect();
        (parts.len() >= 4 && parts[1] == "name" && !parts[3].is_empty())
            .then(|| parts[3].to_string())
    })
}

/// Proton folder for a Steam app: the configured tool, or the newest installed Proton.
pub fn proton_for(appid: u32) -> Result<PathBuf> {
    let root = steam_root()?;
    let protons = find_protons(&root);
    let configured = fs::read_to_string(root.join("config/config.vdf"))
        .ok()
        .and_then(|t| compat_tool_name(&t, appid));
    if let Some(name) = &configured {
        // Our own entries link `files` to the wrapped Proton's `files` folder.
        let tool = root.join("compatibilitytools.d").join(name);
        if let Ok(files) = fs::canonicalize(tool.join("files"))
            && let Some(dir) = files.parent()
            && dir.join("proton").is_file()
        {
            return Ok(dir.to_path_buf());
        }
        if let Some(p) = protons
            .iter()
            .find(|p| &p.name == name || p.dir.ends_with(name))
        {
            return Ok(p.dir.clone());
        }
    }
    // Newest: GE-Proton and Proton sort by version within their family; prefer the
    // last one found (find_protons sorts by name).
    protons
        .last()
        .map(|p| p.dir.clone())
        .with_context(|| match configured {
            Some(n) => format!("Proton '{n}' (set in Steam for this game) not found"),
            None => "no Proton installation found".into(),
        })
}

fn wine_plan(wine: &Path, prefix: Option<&Path>, exe: &Path, args: &[String]) -> RunPlan {
    let mut env = Vec::new();
    if let Some(p) = prefix {
        env.push(("WINEPREFIX".into(), p.to_string_lossy().into_owned()));
    }
    let mut program = vec![
        wine.to_string_lossy().into_owned(),
        exe.to_string_lossy().into_owned(),
    ];
    program.extend(args.iter().cloned());
    RunPlan { program, env }
}

fn umu_plan(
    start: Start,
    umu: &Path,
    proton: &Path,
    prefix: &Path,
    appid: u32,
    exe: &Path,
    args: &[String],
) -> RunPlan {
    let mut program = vec![
        umu.to_string_lossy().into_owned(),
        exe.to_string_lossy().into_owned(),
    ];
    program.extend(args.iter().cloned());
    let mut plan = RunPlan {
        program,
        env: vec![
            ("WINEPREFIX".into(), prefix.to_string_lossy().into_owned()),
            ("PROTONPATH".into(), proton.to_string_lossy().into_owned()),
            ("GAMEID".into(), format!("umu-{appid}")),
            ("STORE".into(), "none".into()),
        ],
    };
    if start == Start::Console {
        plan.env
            .push(("PROTON_VERB".into(), start.proton_verb().into()));
    }
    plan
}

/// What Steam passes so Proton maps the game's library to drive `S:`. Steam writes the
/// game's registry entries (`Installed Path`) with that drive, and Proton removes the
/// drive again when a run lacks these variables, so tools reading the registry (Pandora)
/// would find no game.
fn game_drive_env(game: &Path, compat: &Path) -> Vec<(String, String)> {
    // <library>/steamapps/compatdata/<appid>
    let Some(steamapps) = compat.parent().and_then(Path::parent) else {
        return Vec::new();
    };
    if steamapps.file_name().is_none_or(|n| n != "steamapps") || !game.starts_with(steamapps) {
        return Vec::new();
    }
    vec![
        (
            "STEAM_COMPAT_INSTALL_PATH".into(),
            game.to_string_lossy().into_owned(),
        ),
        (
            "STEAM_COMPAT_LIBRARY_PATHS".into(),
            steamapps.to_string_lossy().into_owned(),
        ),
    ]
}

/// How to run `exe` for this game install. `steam_app_id` overrides the app id passed
/// to Proton (e.g. tools that need their own).
pub fn plan(
    start: Start,
    install: &GameInstall,
    exe: &Path,
    args: &[String],
    steam_app_id: Option<u32>,
) -> Result<RunPlan> {
    let appid = steam_app_id.unwrap_or(install.variant.steam_app_id());
    match &install.runner {
        Runner::Native => bail!("the game is not run through Wine or Proton"),
        Runner::Proton { prefix } => {
            let proton = proton_for(install.variant.steam_app_id())?;
            if let Some(umu) = which("umu-run") {
                return Ok(umu_plan(start, &umu, &proton, prefix, appid, exe, args));
            }
            let compat = prefix
                .parent()
                .context("Proton prefix has no compatdata folder")?;
            let mut program = vec![
                proton.join("proton").to_string_lossy().into_owned(),
                start.proton_verb().into(),
                exe.to_string_lossy().into_owned(),
            ];
            program.extend(args.iter().cloned());
            let mut env = vec![
                (
                    "STEAM_COMPAT_DATA_PATH".into(),
                    compat.to_string_lossy().into_owned(),
                ),
                (
                    "STEAM_COMPAT_CLIENT_INSTALL_PATH".into(),
                    steam_root()?.to_string_lossy().into_owned(),
                ),
                ("STEAM_COMPAT_APP_ID".into(), appid.to_string()),
                ("SteamAppId".into(), appid.to_string()),
                ("SteamGameId".into(), appid.to_string()),
            ];
            env.extend(game_drive_env(&install.path, compat));
            Ok(RunPlan { program, env })
        }
        Runner::Heroic {
            prefix,
            wine,
            wine_type,
        } => {
            let prefix = prefix
                .as_deref()
                .context("Heroic did not report a prefix")?;
            let wine = wine
                .as_deref()
                .context("Heroic did not report a Wine build")?;
            if wine_type.as_deref().is_some_and(|t| t.contains("proton")) {
                let umu = which("umu-run")
                    .context("Heroic uses Proton here; umu-run is needed but not on the PATH")?;
                let proton = if wine.is_dir() {
                    wine.to_path_buf()
                } else {
                    wine.parent()
                        .context("Proton path has no folder")?
                        .to_path_buf()
                };
                Ok(umu_plan(start, &umu, &proton, prefix, appid, exe, args))
            } else {
                Ok(wine_plan(wine, Some(prefix), exe, args))
            }
        }
        Runner::Lutris {
            prefix,
            wine_version,
        } => {
            let wine = wine_version
                .as_deref()
                .map(|v| {
                    home()
                        .join(".local/share/lutris/runners/wine")
                        .join(v)
                        .join("bin/wine")
                })
                .filter(|w| w.is_file())
                .or_else(|| which("wine"))
                .context("no Wine build for Lutris found")?;
            Ok(wine_plan(&wine, prefix.as_deref(), exe, args))
        }
        Runner::Manual { prefix, wine } => {
            let wine = wine
                .clone()
                .or_else(|| which("wine"))
                .context("no Wine binary configured")?;
            if wine.join("proton").is_file() {
                let prefix = prefix.as_deref().context("no prefix configured")?;
                let umu = which("umu-run").context("Proton needs umu-run on the PATH here")?;
                return Ok(umu_plan(start, &umu, &wine, prefix, appid, exe, args));
            }
            Ok(wine_plan(&wine, prefix.as_deref(), exe, args))
        }
        Runner::Bottles { .. } => bail!(
            "Bottles is not supported for launching yet (its Flatpak sandbox does not see the overlay)"
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_the_game_library_drive() {
        let compat = Path::new("/lib/steamapps/compatdata/489830");
        let env = game_drive_env(
            Path::new("/lib/steamapps/common/Skyrim Special Edition"),
            compat,
        );
        assert_eq!(
            env,
            [
                (
                    "STEAM_COMPAT_INSTALL_PATH".to_string(),
                    "/lib/steamapps/common/Skyrim Special Edition".to_string()
                ),
                (
                    "STEAM_COMPAT_LIBRARY_PATHS".to_string(),
                    "/lib/steamapps".to_string()
                ),
            ]
        );
        // A game outside the prefix's library gets no drive.
        assert!(game_drive_env(Path::new("/other/Skyrim"), compat).is_empty());
    }

    #[test]
    fn reads_compat_tool_mapping() {
        let vdf = r#""InstallConfigStore"
{
	"Software"
	{
		"Valve"
		{
			"Steam"
			{
				"CompatToolMapping"
				{
					"0"
					{
						"name"		"proton_9"
					}
					"489830"
					{
						"name"		"GE-Proton11-6-x86_64"
						"config"		""
						"priority"		"250"
					}
				}
			}
		}
	}
}"#;
        assert_eq!(
            compat_tool_name(vdf, 489830).as_deref(),
            Some("GE-Proton11-6-x86_64")
        );
        assert_eq!(compat_tool_name(vdf, 611670), None);
    }

    #[test]
    fn plans_wine_and_lutris() {
        let install = GameInstall {
            variant: striptease_game::GameVariant::SkyrimSE,
            store: striptease_game::Store::Gog,
            source: striptease_game::Source::Manual,
            path: "/games/skyrim".into(),
            runner: Runner::Manual {
                prefix: Some("/pfx".into()),
                wine: Some("/opt/wine/bin/wine".into()),
            },
        };
        let p = plan(
            Start::Program,
            &install,
            Path::new("/tools/SSEEdit.exe"),
            &["-quickautoclean".into()],
            None,
        )
        .unwrap();
        assert_eq!(
            p.program,
            [
                "/opt/wine/bin/wine",
                "/tools/SSEEdit.exe",
                "-quickautoclean"
            ]
        );
        assert_eq!(p.env, [("WINEPREFIX".to_string(), "/pfx".to_string())]);
    }
}

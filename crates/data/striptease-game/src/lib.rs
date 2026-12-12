//! Game variants and detection of installed Skyrim copies.
//!
//! Sources:
//! - Steam: `libraryfolders.vdf` + `appmanifest_<appid>.acf` (SE and VR); on Linux the
//!   Proton prefix is `steamapps/compatdata/<appid>/pfx`.
//! - Windows: GOG via the registry, Epic via the launcher's `.item` manifests.
//! - Linux: Heroic (GOG and Epic/Legendary, native and Flatpak), Lutris (game YAML files),
//!   Bottles (best effort, `bottle.yml`).
//! - Manual: any folder with `SkyrimSE.exe`/`SkyrimVR.exe` via [`identify_install`].
//!
//! Every candidate is verified by checking that the game executable exists.

pub mod linux;
pub mod registry;
pub mod steam;
pub mod variant;
pub mod vdf;
#[cfg(windows)]
pub mod windows;

use std::path::{Path, PathBuf};

use serde::Serialize;

pub use variant::{GameVariant, Store};

/// How the game is run.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Runner {
    /// Windows: run the executable directly.
    Native,
    /// Steam Proton; `prefix` is the Wine prefix (`…/compatdata/<appid>/pfx`).
    Proton { prefix: PathBuf },
    /// Heroic: Wine or Proton build plus prefix (umu-run for Proton).
    Heroic {
        prefix: Option<PathBuf>,
        wine: Option<PathBuf>,
        wine_type: Option<String>,
    },
    /// Lutris: Wine version name and prefix from the game's YAML file.
    Lutris {
        prefix: Option<PathBuf>,
        wine_version: Option<String>,
    },
    /// Bottles (best effort): the bottle folder is the prefix.
    Bottles {
        bottle: PathBuf,
        runner: Option<String>,
    },
    /// Manually configured prefix and Wine/Proton binary.
    Manual {
        prefix: Option<PathBuf>,
        wine: Option<PathBuf>,
    },
}

/// Where the installation was found.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum Source {
    Steam,
    GogRegistry,
    EpicManifest,
    Heroic,
    Lutris,
    Bottles,
    Manual,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GameInstall {
    pub variant: GameVariant,
    pub store: Store,
    pub source: Source,
    pub path: PathBuf,
    pub runner: Runner,
}

impl GameInstall {
    /// Wine prefix (Linux only).
    pub fn prefix(&self) -> Option<&Path> {
        match &self.runner {
            Runner::Native => None,
            Runner::Proton { prefix } => Some(prefix),
            Runner::Heroic { prefix, .. }
            | Runner::Lutris { prefix, .. }
            | Runner::Manual { prefix, .. } => prefix.as_deref(),
            Runner::Bottles { bottle, .. } => Some(bottle),
        }
    }

    /// `Documents/My Games/<folder>`: INIs and saves.
    pub fn my_games_dir(&self, env: &Env) -> Option<PathBuf> {
        let folder = self.variant.my_games_folder(self.store);
        match self.prefix() {
            Some(prefix) => Some(
                linux::prefix_user_dir(prefix, env)?
                    .join("Documents/My Games")
                    .join(folder),
            ),
            None => Some(env.documents.as_ref()?.join("My Games").join(folder)),
        }
    }

    pub fn saves_dir(&self, env: &Env) -> Option<PathBuf> {
        Some(self.my_games_dir(env)?.join("Saves"))
    }

    /// `AppData/Local/<folder>`: the game's own `plugins.txt` and `loadorder.txt`.
    pub fn app_data_dir(&self, env: &Env) -> Option<PathBuf> {
        let folder = self.variant.my_games_folder(self.store);
        match self.prefix() {
            Some(prefix) => Some(
                linux::prefix_user_dir(prefix, env)?
                    .join("AppData/Local")
                    .join(folder),
            ),
            None => Some(env.local_app_data.as_ref()?.join(folder)),
        }
    }
}

/// Paths used for detection. [`Env::from_system`] fills them from the environment;
/// tests point them at fixtures.
#[derive(Debug, Clone, Default)]
pub struct Env {
    pub home: PathBuf,
    /// `$XDG_CONFIG_HOME` (Linux) or `%APPDATA%` (Windows).
    pub config_dir: PathBuf,
    /// `$XDG_DATA_HOME` (Linux).
    pub data_dir: PathBuf,
    /// Windows: user's Documents folder.
    pub documents: Option<PathBuf>,
    /// Windows: `%LOCALAPPDATA%`.
    pub local_app_data: Option<PathBuf>,
    /// Windows: `%ProgramData%`.
    pub program_data: Option<PathBuf>,
    /// Login name, used to find the user folder inside Wine prefixes.
    pub user: Option<String>,
    /// Extra Steam roots (tests, unusual setups). Defaults are always searched.
    pub steam_roots: Vec<PathBuf>,
}

impl Env {
    pub fn from_system() -> Self {
        let var = |k: &str| std::env::var_os(k).map(PathBuf::from);
        let home = var("HOME")
            .or_else(|| var("USERPROFILE"))
            .unwrap_or_default();
        if cfg!(windows) {
            Self {
                config_dir: var("APPDATA").unwrap_or_else(|| home.join("AppData/Roaming")),
                data_dir: var("LOCALAPPDATA").unwrap_or_else(|| home.join("AppData/Local")),
                documents: Some(home.join("Documents")),
                local_app_data: var("LOCALAPPDATA"),
                program_data: var("ProgramData"),
                user: std::env::var("USERNAME").ok(),
                home,
                steam_roots: Vec::new(),
            }
        } else {
            Self {
                config_dir: var("XDG_CONFIG_HOME").unwrap_or_else(|| home.join(".config")),
                data_dir: var("XDG_DATA_HOME").unwrap_or_else(|| home.join(".local/share")),
                documents: None,
                local_app_data: None,
                program_data: None,
                user: std::env::var("USER").ok(),
                home,
                steam_roots: Vec::new(),
            }
        }
    }
}

/// Finds all installed Skyrim SE/VR copies, deduplicated by path.
pub fn detect(env: &Env) -> Vec<GameInstall> {
    let mut out = steam::detect(env);
    #[cfg(windows)]
    out.extend(windows::detect(env));
    #[cfg(not(windows))]
    out.extend(linux::detect(env));
    let mut seen = std::collections::HashSet::new();
    out.retain(|g| seen.insert(g.path.clone()));
    out
}

/// Builds an installation from a folder chosen by the user.
pub fn identify_install(path: &Path, runner: Runner) -> Option<GameInstall> {
    let variant = GameVariant::identify(path)?;
    Some(GameInstall {
        variant,
        store: Store::identify(path),
        source: Source::Manual,
        path: path.to_path_buf(),
        runner,
    })
}

/// The install of the game at `path` with its runner: the detected install with the
/// same folder, else a manual entry (native on Windows, without Wine on Linux).
pub fn install_for(path: &Path, env: &Env) -> Option<GameInstall> {
    let wanted = std::fs::canonicalize(path).ok();
    detect(env)
        .into_iter()
        .find(|g| std::fs::canonicalize(&g.path).ok() == wanted)
        .or_else(|| {
            let runner = if cfg!(windows) {
                Runner::Native
            } else {
                Runner::Manual {
                    prefix: None,
                    wine: None,
                }
            };
            identify_install(path, runner)
        })
}

#[cfg(test)]
pub(crate) mod testutil {
    use std::fs;
    use std::path::{Path, PathBuf};

    pub fn tmp(name: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!("striptease-game-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&p);
        fs::create_dir_all(&p).unwrap();
        p
    }

    /// `path` for embedding in a VDF or JSON string, where `\` must be escaped (Windows).
    pub fn escaped(path: &Path) -> String {
        path.display().to_string().replace('\\', "\\\\")
    }

    pub fn write(path: &Path, contents: &str) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, contents).unwrap();
    }
}

#[cfg(test)]
mod tests {
    use super::testutil::*;
    use super::*;

    #[test]
    fn identifies_manual_install_and_paths() {
        let root = tmp("manual");
        let game = root.join("Skyrim");
        write(&game.join("SkyrimSE.exe"), "");
        write(&game.join("Galaxy64.dll"), "");
        let prefix = root.join("pfx");
        std::fs::create_dir_all(prefix.join("drive_c/users/steamuser")).unwrap();
        let g = identify_install(
            &game,
            Runner::Manual {
                prefix: Some(prefix.clone()),
                wine: None,
            },
        )
        .unwrap();
        assert_eq!((g.variant, g.store), (GameVariant::SkyrimSE, Store::Gog));
        let env = Env::default();
        assert_eq!(
            g.saves_dir(&env).unwrap(),
            prefix.join(
                "drive_c/users/steamuser/Documents/My Games/Skyrim Special Edition GOG/Saves"
            )
        );
        assert!(identify_install(&root, Runner::Native).is_none());
        std::fs::remove_dir_all(root).unwrap();
    }
}

//! Reading an MO2 instance (a folder containing `ModOrganizer.ini`).

use std::fs;
use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::categories::{self, Category};
use crate::fsutil::write_atomic;
use crate::modlist::{self, ModEntry};
use crate::paths::{from_mo2, to_mo2};
use crate::qtini::{IniEdit, QtIni, QtIniWriter};

#[derive(Debug, thiserror::Error)]
pub enum InstanceError {
    #[error("no ModOrganizer.ini in {0}")]
    NotAnInstance(PathBuf),
    #[error("profile '{0}' not found")]
    ProfileNotFound(String),
    #[error("{0} already contains an instance")]
    AlreadyExists(PathBuf),
    #[error("{0}")]
    Invalid(String),
    #[error("i/o error at {path}: {source}")]
    Io {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
}

pub(crate) fn io_err(path: &Path) -> impl FnOnce(std::io::Error) -> InstanceError + '_ {
    move |source| InstanceError::Io {
        path: path.to_path_buf(),
        source,
    }
}

fn read(path: &Path) -> Result<String, InstanceError> {
    fs::read(path)
        .map(|b| String::from_utf8_lossy(&b).into_owned())
        .map_err(io_err(path))
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Executable {
    pub title: String,
    pub binary: PathBuf,
    pub arguments: String,
    pub working_directory: Option<PathBuf>,
    /// Steam app id to set for the process (`SteamAppId`), empty = none.
    pub steam_app_id: String,
    /// Hidden in MO2's executable list.
    pub hide: bool,
    /// Shown in MO2's toolbar.
    pub toolbar: bool,
}

/// Directory layout and settings of an instance.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Instance {
    pub root: PathBuf,
    pub game_name: String,
    pub game_path: PathBuf,
    pub base_dir: PathBuf,
    pub mods_dir: PathBuf,
    pub downloads_dir: PathBuf,
    pub profiles_dir: PathBuf,
    pub overwrite_dir: PathBuf,
    pub selected_profile: Option<String>,
    pub executables: Vec<Executable>,
}

impl Instance {
    pub fn open(root: impl AsRef<Path>) -> Result<Self, InstanceError> {
        let root = root.as_ref().to_path_buf();
        let ini_path = root.join("ModOrganizer.ini");
        if !ini_path.is_file() {
            return Err(InstanceError::NotAnInstance(root));
        }
        let ini = QtIni::parse(&read(&ini_path)?);

        let base_dir = ini
            .get("Settings", "base_directory")
            .filter(|s| !s.is_empty())
            .map(from_mo2)
            .unwrap_or_else(|| root.clone());
        let dir = |key: &str, default: &str| -> PathBuf {
            match ini.get("Settings", key).filter(|s| !s.is_empty()) {
                Some(v) => {
                    let base = base_dir.to_string_lossy();
                    from_mo2(&v.replace("%BASE_DIR%", &base))
                }
                None => base_dir.join(default),
            }
        };

        let executables = ini
            .array("customExecutables")
            .into_iter()
            .filter_map(|e| {
                Some(Executable {
                    title: e.get("title")?.clone(),
                    binary: from_mo2(e.get("binary")?),
                    arguments: e.get("arguments").cloned().unwrap_or_default(),
                    working_directory: e
                        .get("workingDirectory")
                        .filter(|s| !s.is_empty())
                        .map(|s| from_mo2(s)),
                    steam_app_id: e.get("steamAppID").cloned().unwrap_or_default(),
                    hide: e.get("hide").is_some_and(|v| v == "true"),
                    toolbar: e.get("toolbar").is_some_and(|v| v == "true"),
                })
            })
            .collect();

        Ok(Self {
            game_name: ini
                .get("General", "gameName")
                .unwrap_or_default()
                .to_string(),
            game_path: ini
                .get("General", "gamePath")
                .map(from_mo2)
                .unwrap_or_default(),
            mods_dir: dir("mod_directory", "mods"),
            downloads_dir: dir("download_directory", "downloads"),
            profiles_dir: dir("profiles_directory", "profiles"),
            overwrite_dir: dir("overwrite_directory", "overwrite"),
            selected_profile: ini.get("General", "selected_profile").map(str::to_string),
            base_dir,
            root,
            executables,
        })
    }

    pub fn profiles(&self) -> Result<Vec<String>, InstanceError> {
        let entries = fs::read_dir(&self.profiles_dir).map_err(io_err(&self.profiles_dir))?;
        let mut names: Vec<String> = entries
            .filter_map(Result::ok)
            .filter(|e| e.path().join("modlist.txt").is_file())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        Ok(names)
    }

    /// Loads the mod list of a profile, ordered from lowest to highest priority.
    pub fn mod_list(&self, profile: &str) -> Result<Vec<ModEntry>, InstanceError> {
        let path = self.profiles_dir.join(profile).join("modlist.txt");
        if !path.is_file() {
            return Err(InstanceError::ProfileNotFound(profile.to_string()));
        }
        Ok(modlist::parse(&read(&path)?))
    }

    /// Contents of a profile's `plugins.txt` and `loadorder.txt` (each `None` if missing).
    pub fn plugin_files(&self, profile: &str) -> (Option<String>, Option<String>) {
        let dir = self.profiles_dir.join(profile);
        let read = |name: &str| {
            fs::read(dir.join(name))
                .ok()
                .map(|b| String::from_utf8_lossy(&b).into_owned())
        };
        (read("plugins.txt"), read("loadorder.txt"))
    }

    /// Writes the executables list (`[customExecutables]` in `ModOrganizer.ini`) the way
    /// MO2 writes it: forward-slash Windows paths, `ownicon=true`.
    pub fn write_executables(&mut self, exes: &[Executable]) -> Result<(), InstanceError> {
        let path_value = |p: &Path| crate::qtini::escape(&to_mo2(p).replace('\\', "/"));
        let b = |v: bool| if v { "true" } else { "false" }.to_string();
        let items: Vec<Vec<(String, String)>> = exes
            .iter()
            .map(|e| {
                vec![
                    ("arguments".into(), crate::qtini::escape(&e.arguments)),
                    ("binary".into(), path_value(&e.binary)),
                    ("hide".into(), b(e.hide)),
                    ("ownicon".into(), "true".into()),
                    ("steamAppID".into(), crate::qtini::escape(&e.steam_app_id)),
                    ("title".into(), crate::qtini::escape(&e.title)),
                    ("toolbar".into(), b(e.toolbar)),
                    (
                        "workingDirectory".into(),
                        e.working_directory
                            .as_deref()
                            .map(path_value)
                            .unwrap_or_default(),
                    ),
                ]
            })
            .collect();
        self.edit_ini(|ini| {
            ini.set_array("customExecutables", &items);
        })?;
        self.executables = exes.to_vec();
        Ok(())
    }

    /// Applies an edit to `ModOrganizer.ini`, keeping all other lines.
    pub fn edit_ini(&self, f: impl FnOnce(&mut IniEdit)) -> Result<(), InstanceError> {
        let path = self.root.join("ModOrganizer.ini");
        let text = fs::read(&path)
            .map(|b| String::from_utf8_lossy(&b).into_owned())
            .map_err(io_err(&path))?;
        let mut edit = IniEdit::new(&text);
        f(&mut edit);
        write_atomic(&path, edit.finish().as_bytes()).map_err(io_err(&path))
    }

    pub fn mod_path(&self, name: &str) -> PathBuf {
        self.mods_dir.join(name)
    }

    /// Categories from `categories.dat` in the instance folder (empty if missing).
    pub fn categories(&self) -> Vec<Category> {
        fs::read(self.root.join("categories.dat"))
            .map(|b| categories::parse(&String::from_utf8_lossy(&b)))
            .unwrap_or_default()
    }

    /// The folder for S.T.R.I.P.T.E.A.S.E.'s own data (`.striptease/`, ignored by MO2).
    pub fn data_dir(&self) -> PathBuf {
        self.base_dir.join(".striptease")
    }

    /// Creates a new portable instance in `root` (which may exist but must not contain
    /// `ModOrganizer.ini`) with a `Default` profile, then opens it.
    pub fn create_portable(
        root: impl AsRef<Path>,
        new: &NewInstance,
    ) -> Result<Self, InstanceError> {
        let root = root.as_ref();
        let ini_path = root.join("ModOrganizer.ini");
        if ini_path.exists() {
            return Err(InstanceError::AlreadyExists(root.to_path_buf()));
        }
        let profile = root.join("profiles").join(DEFAULT_PROFILE);
        for dir in [
            root.join("mods"),
            root.join("downloads"),
            root.join("overwrite"),
            profile.clone(),
        ] {
            fs::create_dir_all(&dir).map_err(io_err(&dir))?;
        }
        const HEADER: &str = "# This file was automatically generated by Mod Organizer.\n";
        for (name, contents) in [
            ("modlist.txt", HEADER),
            ("plugins.txt", HEADER),
            ("loadorder.txt", HEADER),
            (
                "settings.ini",
                "[General]\nLocalSaves=false\nLocalSettings=false\nAutomaticArchiveInvalidation=false\n",
            ),
        ] {
            let p = profile.join(name);
            write_atomic(&p, contents.as_bytes()).map_err(io_err(&p))?;
        }

        let mut w = QtIniWriter::new();
        w.section("General")
            .value("gameName", &new.game_name)
            .byte_array("gamePath", &to_mo2(&new.game_path))
            .byte_array("selected_profile", DEFAULT_PROFILE);
        if let Some(edition) = &new.game_edition {
            w.value("game_edition", edition);
        }
        w.section("Settings").value("style", "");
        write_atomic(&ini_path, w.finish().as_bytes()).map_err(io_err(&ini_path))?;
        Self::open(root)
    }
}

pub const DEFAULT_PROFILE: &str = "Default";

/// Parameters for [`Instance::create_portable`].
#[derive(Debug, Clone)]
pub struct NewInstance {
    /// MO2 game name, e.g. `Skyrim Special Edition` or `Skyrim VR`.
    pub game_name: String,
    pub game_path: PathBuf,
    /// MO2 edition key (`Steam`, `GOG`, `Epic Games`), if known.
    pub game_edition: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn creates_and_reopens_portable_instance() {
        let root = std::env::temp_dir().join(format!("striptease-new-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let game = root.join("game");
        let inst = Instance::create_portable(
            root.join("inst"),
            &NewInstance {
                game_name: "Skyrim Special Edition".into(),
                game_path: game.clone(),
                game_edition: Some("Steam".into()),
            },
        )
        .unwrap();
        assert_eq!(inst.game_name, "Skyrim Special Edition");
        assert_eq!(inst.game_path, game);
        assert_eq!(inst.selected_profile.as_deref(), Some(DEFAULT_PROFILE));
        assert_eq!(inst.profiles().unwrap(), vec![DEFAULT_PROFILE.to_string()]);
        assert!(inst.mod_list(DEFAULT_PROFILE).unwrap().is_empty());
        assert!(inst.mods_dir.is_dir() && inst.overwrite_dir.is_dir());
        let mut inst = inst;
        inst.write_executables(&[Executable {
            title: "SKSE".into(),
            binary: game.join("skse64_loader.exe"),
            arguments: "-a, b".into(),
            working_directory: Some(game.clone()),
            steam_app_id: String::new(),
            hide: false,
            toolbar: true,
        }])
        .unwrap();
        let re = Instance::open(&inst.root).unwrap();
        assert_eq!(re.executables.len(), 1);
        assert_eq!(re.executables[0].binary, game.join("skse64_loader.exe"));
        assert_eq!(re.executables[0].arguments, "-a, b");
        assert!(re.executables[0].toolbar);
        assert!(matches!(
            Instance::create_portable(
                &inst.root,
                &NewInstance {
                    game_name: String::new(),
                    game_path: game,
                    game_edition: None,
                }
            ),
            Err(InstanceError::AlreadyExists(_))
        ));
        fs::remove_dir_all(root).unwrap();
    }
}

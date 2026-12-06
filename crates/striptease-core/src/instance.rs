//! Reading an MO2 instance (a folder containing `ModOrganizer.ini`).

use std::fs;
use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::modlist::{self, ModEntry};
use crate::paths::from_mo2;
use crate::qtini::QtIni;

#[derive(Debug, thiserror::Error)]
pub enum InstanceError {
    #[error("no ModOrganizer.ini in {0}")]
    NotAnInstance(PathBuf),
    #[error("profile '{0}' not found")]
    ProfileNotFound(String),
    #[error("i/o error at {path}: {source}")]
    Io {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
}

fn read(path: &Path) -> Result<String, InstanceError> {
    fs::read(path)
        .map(|b| String::from_utf8_lossy(&b).into_owned())
        .map_err(|source| InstanceError::Io {
            path: path.to_path_buf(),
            source,
        })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Executable {
    pub title: String,
    pub binary: PathBuf,
    pub arguments: String,
    pub working_directory: Option<PathBuf>,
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
        let entries = fs::read_dir(&self.profiles_dir).map_err(|source| InstanceError::Io {
            path: self.profiles_dir.clone(),
            source,
        })?;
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

    pub fn mod_path(&self, name: &str) -> PathBuf {
        self.mods_dir.join(name)
    }
}

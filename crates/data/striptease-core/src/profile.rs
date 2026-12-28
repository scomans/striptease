//! Profile management: create, copy, rename, remove, select, per-profile settings
//! (PLAN Phase 4). Formats as MO2 writes them.
//!
//! Removing never deletes: the folder moves to `.striptease/trash/profiles/`.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use crate::fsutil::write_atomic;
use crate::instance::{Instance, InstanceError, io_err};
use crate::modlist::{self, EntryState, MO2_HEADER};
use crate::pluginlist::{self, PluginEntry};
use crate::qtini::{IniEdit, QtIni};

/// In the profile folder, so that it is copied and renamed with the profile.
const REMEMBERED_PLUGINS: &str = "plugins.striptease.txt";

/// Per-profile options from `settings.ini`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ProfileSettings {
    /// The profile has its own game INIs (`LocalSettings`).
    pub local_settings: bool,
    /// The profile has its own save folder (`LocalSaves`).
    pub local_saves: bool,
}

/// Checks a profile name: not empty, no path separators or characters Windows forbids.
pub fn validate_name(name: &str) -> Result<(), String> {
    let t = name.trim();
    if t.is_empty() {
        return Err("the name is empty".into());
    }
    if t != name {
        return Err("the name starts or ends with a space".into());
    }
    if let Some(c) = name.chars().find(|c| {
        matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') || c.is_control()
    }) {
        return Err(format!("the name contains '{c}'"));
    }
    if name == "." || name == ".." || name.ends_with('.') {
        return Err("the name must not end with a dot".into());
    }
    Ok(())
}

impl Instance {
    pub fn profile_dir(&self, name: &str) -> PathBuf {
        self.profiles_dir.join(name)
    }

    fn check_new_profile(&self, name: &str) -> Result<PathBuf, InstanceError> {
        validate_name(name).map_err(|e| InstanceError::Invalid(format!("profile name: {e}")))?;
        let dir = self.profile_dir(name);
        // Case-insensitive clash check (Windows, and MO2 itself).
        let lower = name.to_lowercase();
        if dir.exists()
            || self
                .profiles()
                .unwrap_or_default()
                .iter()
                .any(|p| p.to_lowercase() == lower)
        {
            return Err(InstanceError::Invalid(format!(
                "a profile named '{name}' already exists"
            )));
        }
        Ok(dir)
    }

    /// Creates a profile. Its mod list contains the mods of `template` (if given) in the
    /// same order, all disabled; plugin lists start empty. With `local_settings`, the
    /// game INIs are copied from `ini_source` (e.g. `My Games/Skyrim Special Edition`),
    /// missing ones are created empty.
    pub fn create_profile(
        &self,
        name: &str,
        template: Option<&str>,
        settings: ProfileSettings,
        ini_files: &[&str],
        ini_source: Option<&Path>,
    ) -> Result<(), InstanceError> {
        let dir = self.check_new_profile(name)?;
        let mut entries = match template {
            Some(t) => self.mod_list(t)?,
            None => Vec::new(),
        };
        for e in &mut entries {
            if e.state == EntryState::Enabled {
                e.state = EntryState::Disabled;
            }
        }
        fs::create_dir_all(&dir).map_err(io_err(&dir))?;
        let header = format!("{MO2_HEADER}\r\n");
        for (file, contents) in [
            ("modlist.txt", modlist::serialize(&entries)),
            ("plugins.txt", header.clone()),
            ("loadorder.txt", header),
        ] {
            let p = dir.join(file);
            write_atomic(&p, contents.as_bytes()).map_err(io_err(&p))?;
        }
        write_settings(&dir, settings).map_err(io_err(&dir))?;
        if settings.local_settings {
            copy_inis(&dir, ini_files, ini_source).map_err(io_err(&dir))?;
        }
        if settings.local_saves {
            let saves = dir.join("saves");
            fs::create_dir_all(&saves).map_err(io_err(&saves))?;
        }
        Ok(())
    }

    /// Copies a profile with everything in it (lists, INIs, local saves).
    pub fn copy_profile(&self, from: &str, to: &str) -> Result<(), InstanceError> {
        let src = self.profile_dir(from);
        if !src.join("modlist.txt").is_file() {
            return Err(InstanceError::ProfileNotFound(from.to_string()));
        }
        let dst = self.check_new_profile(to)?;
        copy_dir(&src, &dst).map_err(io_err(&dst))
    }

    /// Renames a profile; updates `selected_profile` if it was selected.
    pub fn rename_profile(&mut self, from: &str, to: &str) -> Result<(), InstanceError> {
        let src = self.profile_dir(from);
        if !src.join("modlist.txt").is_file() {
            return Err(InstanceError::ProfileNotFound(from.to_string()));
        }
        // Renaming only the case is allowed.
        let dst = if from.to_lowercase() == to.to_lowercase() {
            validate_name(to).map_err(|e| InstanceError::Invalid(format!("profile name: {e}")))?;
            self.profile_dir(to)
        } else {
            self.check_new_profile(to)?
        };
        fs::rename(&src, &dst).map_err(io_err(&src))?;
        if self.selected_profile.as_deref() == Some(from) {
            self.select_profile(to)?;
        }
        Ok(())
    }

    /// Moves a profile to `.striptease/trash/profiles/<name>-<unix time>`. The selected
    /// profile cannot be removed.
    pub fn remove_profile(&self, name: &str) -> Result<PathBuf, InstanceError> {
        let src = self.profile_dir(name);
        if !src.join("modlist.txt").is_file() {
            return Err(InstanceError::ProfileNotFound(name.to_string()));
        }
        if self.selected_profile.as_deref() == Some(name) {
            return Err(InstanceError::Invalid(
                "the selected profile cannot be removed; select another one first".into(),
            ));
        }
        let trash = self.data_dir().join("trash").join("profiles");
        fs::create_dir_all(&trash).map_err(io_err(&trash))?;
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let dst = trash.join(format!("{name}-{stamp}"));
        if fs::rename(&src, &dst).is_err() {
            // Different file system: copy, then remove.
            copy_dir(&src, &dst).map_err(io_err(&dst))?;
            fs::remove_dir_all(&src).map_err(io_err(&src))?;
        }
        Ok(dst)
    }

    /// Writes `selected_profile` into `ModOrganizer.ini` (MO2 opens it next time).
    pub fn select_profile(&mut self, name: &str) -> Result<(), InstanceError> {
        self.edit_ini(|e| {
            e.set_byte_array("General", "selected_profile", name);
        })?;
        self.selected_profile = Some(name.to_string());
        Ok(())
    }

    pub fn profile_settings(&self, name: &str) -> ProfileSettings {
        read_settings(&self.profile_dir(name))
    }

    /// Changes `LocalSettings`/`LocalSaves`. Turning local settings on copies the game
    /// INIs into the profile (if it has none yet).
    pub fn set_profile_settings(
        &self,
        name: &str,
        settings: ProfileSettings,
        ini_files: &[&str],
        ini_source: Option<&Path>,
    ) -> Result<(), InstanceError> {
        let dir = self.profile_dir(name);
        if !dir.join("modlist.txt").is_file() {
            return Err(InstanceError::ProfileNotFound(name.to_string()));
        }
        write_settings(&dir, settings).map_err(io_err(&dir))?;
        if settings.local_settings {
            copy_inis(&dir, ini_files, ini_source).map_err(io_err(&dir))?;
        }
        if settings.local_saves {
            let saves = dir.join("saves");
            fs::create_dir_all(&saves).map_err(io_err(&saves))?;
        }
        Ok(())
    }

    /// Writes a profile's `modlist.txt` atomically (entries lowest priority first).
    pub fn write_mod_list(
        &self,
        profile: &str,
        entries: &[modlist::ModEntry],
    ) -> Result<(), InstanceError> {
        let p = self.profile_dir(profile).join("modlist.txt");
        write_atomic(&p, modlist::serialize(entries).as_bytes()).map_err(io_err(&p))
    }

    /// Every plugin the profile knows in load order, including those remembered from mods
    /// that are disabled now. `implicit`: see [`pluginlist::build_load_order`].
    pub fn known_plugins(&self, profile: &str, implicit: &[String]) -> Vec<PluginEntry> {
        let (plugins, loadorder) = self.plugin_files(profile);
        let listed = pluginlist::build_load_order(
            plugins.as_deref().unwrap_or(""),
            loadorder.as_deref(),
            implicit,
        );
        let remembered = fs::read(self.profile_dir(profile).join(REMEMBERED_PLUGINS))
            .map(|b| pluginlist::parse_remembered(&String::from_utf8_lossy(&b)))
            .unwrap_or_default();
        pluginlist::with_remembered(listed, remembered)
    }

    /// Writes a profile's `plugins.txt` and `loadorder.txt`. Known plugins that `order`
    /// leaves out are remembered with their place and state.
    pub fn write_plugin_order(
        &self,
        profile: &str,
        order: &[PluginEntry],
    ) -> Result<(), InstanceError> {
        let dir = self.profile_dir(profile);
        let known = pluginlist::with_remembered(order.to_vec(), self.known_plugins(profile, &[]));
        // First, so that nothing is lost if a later write fails.
        let p = dir.join(REMEMBERED_PLUGINS);
        if known.len() > order.len() {
            let text = pluginlist::serialize_plugins_txt(&known);
            write_atomic(&p, text.as_bytes()).map_err(io_err(&p))?;
        } else if p.exists() {
            fs::remove_file(&p).map_err(io_err(&p))?;
        }
        for (file, text) in [
            ("plugins.txt", pluginlist::serialize_plugins_txt(order)),
            ("loadorder.txt", pluginlist::serialize_loadorder_txt(order)),
        ] {
            let p = dir.join(file);
            write_atomic(&p, text.as_bytes()).map_err(io_err(&p))?;
        }
        Ok(())
    }
}

fn read_settings(dir: &Path) -> ProfileSettings {
    let text = fs::read(dir.join("settings.ini"))
        .map(|b| String::from_utf8_lossy(&b).into_owned())
        .unwrap_or_default();
    let ini = QtIni::parse(&text);
    let flag = |k: &str| ini.get("General", k).is_some_and(|v| v.trim() == "true");
    ProfileSettings {
        local_settings: flag("LocalSettings"),
        local_saves: flag("LocalSaves"),
    }
}

fn write_settings(dir: &Path, s: ProfileSettings) -> io::Result<()> {
    let path = dir.join("settings.ini");
    let text = match fs::read(&path) {
        Ok(b) => String::from_utf8_lossy(&b).into_owned(),
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            "[General]\nAutomaticArchiveInvalidation=false\n".to_string()
        }
        Err(e) => return Err(e),
    };
    let mut e = IniEdit::new(&text);
    let b = |v: bool| if v { "true" } else { "false" };
    e.set_raw("General", "LocalSaves", b(s.local_saves))
        .set_raw("General", "LocalSettings", b(s.local_settings));
    write_atomic(&path, e.finish().as_bytes())
}

/// Copies the game INIs into a profile folder; existing profile INIs are kept.
fn copy_inis(dir: &Path, files: &[&str], source: Option<&Path>) -> io::Result<()> {
    for f in files {
        // MO2 stores profile INIs in lower case.
        let dst = dir.join(f.to_lowercase());
        if dst.exists() || dir.join(f).exists() {
            continue;
        }
        let src = source.map(|s| crate::fsutil::join_case_insensitive(s, f));
        match src.filter(|s| s.is_file()) {
            Some(s) => {
                fs::copy(s, &dst)?;
            }
            None => fs::write(&dst, "")?,
        }
    }
    Ok(())
}

fn copy_dir(src: &Path, dst: &Path) -> io::Result<()> {
    fs::create_dir_all(dst)?;
    for e in fs::read_dir(src)? {
        let e = e?;
        let to = dst.join(e.file_name());
        if e.file_type()?.is_dir() {
            copy_dir(&e.path(), &to)?;
        } else {
            fs::copy(e.path(), to)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::instance::NewInstance;

    #[test]
    fn manages_profiles() {
        let root = std::env::temp_dir().join(format!("striptease-prof-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let mut inst = Instance::create_portable(
            root.join("inst"),
            &NewInstance {
                game_name: "Skyrim Special Edition".into(),
                game_path: root.join("game"),
                game_edition: None,
            },
        )
        .unwrap();
        inst.write_mod_list(
            "Default",
            &modlist::parse("+B\r\n-Sep_separator\r\n+A\r\n*DLC: Dawnguard\r\n"),
        )
        .unwrap();
        let src = root.join("mygames");
        fs::create_dir_all(&src).unwrap();
        fs::write(src.join("skyrim.INI"), "[General]\n").unwrap();

        inst.create_profile(
            "New",
            Some("Default"),
            ProfileSettings {
                local_settings: true,
                local_saves: false,
            },
            &["Skyrim.ini", "SkyrimPrefs.ini"],
            Some(&src),
        )
        .unwrap();
        let list = inst.mod_list("New").unwrap();
        assert!(list.iter().all(|e| e.state != EntryState::Enabled));
        assert_eq!(list.len(), 4);
        assert_eq!(list[0].state, EntryState::Unmanaged);
        assert!(inst.profile_settings("New").local_settings);
        let dir = inst.profile_dir("New");
        assert_eq!(
            fs::read_to_string(dir.join("skyrim.ini")).unwrap(),
            "[General]\n"
        );
        assert!(dir.join("skyrimprefs.ini").is_file());

        assert!(
            inst.create_profile("new", None, Default::default(), &[], None)
                .is_err()
        );
        assert!(
            inst.create_profile("a/b", None, Default::default(), &[], None)
                .is_err()
        );

        inst.copy_profile("New", "Copy").unwrap();
        assert!(inst.profile_dir("Copy").join("skyrim.ini").is_file());
        inst.select_profile("Copy").unwrap();
        inst.rename_profile("Copy", "Renamed").unwrap();
        let reopened = Instance::open(&inst.root).unwrap();
        assert_eq!(reopened.selected_profile.as_deref(), Some("Renamed"));
        assert!(inst.remove_profile("Renamed").is_err());
        let trashed = inst.remove_profile("New").unwrap();
        assert!(trashed.join("modlist.txt").is_file());
        assert_eq!(
            inst.profiles().unwrap(),
            vec!["Default".to_string(), "Renamed".to_string()]
        );
        fs::remove_dir_all(root).unwrap();
    }
}

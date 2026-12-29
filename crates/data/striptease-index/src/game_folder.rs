//! The game folder as a started program sees it: the real folder with the `Root/` folders
//! of the active mods on top (Root Builder layout). The launcher puts them together only
//! for the programs it starts, so everything that asks before a start asks here.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use striptease_core::Instance;
use striptease_core::fsutil::join_case_insensitive;

/// Folder of a mod whose contents belong next to the game's program.
const ROOT_FOLDER: &str = "Root";

pub struct GameFolder {
    game: PathBuf,
    /// The active mods' `Root/` folders, highest priority first.
    roots: Vec<PathBuf>,
}

impl GameFolder {
    /// The game folder with the active mods of a profile. A profile without a readable mod
    /// list has no mods.
    pub fn of_profile(instance: &Instance, profile: &str) -> Self {
        let mods = instance.mod_list(profile).unwrap_or_default();
        Self {
            game: instance.game_path.clone(),
            roots: mods
                .iter()
                .rev()
                .filter(|m| m.is_active())
                .map(|m| join_case_insensitive(&instance.mod_path(&m.name), ROOT_FOLDER))
                .filter(|dir| dir.is_dir())
                .collect(),
        }
    }

    /// The file on disk behind `path`: for a path inside the game folder the one of the
    /// winning mod or the game's own, for any other path the file itself.
    pub fn file(&self, path: &Path) -> Option<PathBuf> {
        let from_mod = path.strip_prefix(&self.game).ok().and_then(|rel| {
            let rel = rel.to_string_lossy().replace('\\', "/");
            self.roots
                .iter()
                .map(|root| join_case_insensitive(root, &rel))
                .find(|f| f.is_file())
        });
        from_mod.or_else(|| path.is_file().then(|| path.to_path_buf()))
    }

    /// The files directly next to the game's program, as they lie on disk.
    pub fn top_files(&self) -> Vec<PathBuf> {
        let mut files = BTreeMap::new();
        for dir in self.roots.iter().chain([&self.game]) {
            for e in fs::read_dir(dir).into_iter().flatten().flatten() {
                if e.path().is_file() {
                    files
                        .entry(e.file_name().to_string_lossy().to_lowercase())
                        .or_insert_with(|| e.path());
                }
            }
        }
        files.into_values().collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn active_mods_lie_over_the_game_folder() {
        let root = std::env::temp_dir().join(format!("striptease-gamedir-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let write = |rel: &str, text: &str| {
            let p = root.join(rel);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(p, text).unwrap();
        };
        let game = root.join("game");
        write(
            "ModOrganizer.ini",
            &format!("[General]\ngamePath=@ByteArray({})\n", game.display()).replace('\\', "\\\\"),
        );
        write("profiles/Default/modlist.txt", "+High\n-Off\n+Low\n");
        write("game/SkyrimSE.exe", "game");
        write("game/dxgi.dll", "game");
        write("mods/Low/Root/loader.exe", "low");
        write("mods/High/root/Loader.exe", "high");
        write("mods/High/root/DXGI.dll", "high");
        write("mods/Off/Root/off.exe", "off");
        write("mods/Low/plain.exe", "low");

        let folder = GameFolder::of_profile(&Instance::open(&root).unwrap(), "Default");
        let text = |p: PathBuf| fs::read_to_string(p).unwrap();
        let read = |rel: &str| folder.file(&game.join(rel)).map(text);
        assert_eq!(read("loader.exe").as_deref(), Some("high"));
        assert_eq!(read("SkyrimSE.exe").as_deref(), Some("game"));
        assert_eq!(read("off.exe"), None, "the mod is switched off");
        assert_eq!(read("plain.exe"), None, "belongs into Data");
        let outside = root.join("mods/Low/plain.exe");
        assert_eq!(folder.file(&outside), Some(outside));

        let top: Vec<String> = folder.top_files().into_iter().map(text).collect();
        assert_eq!(top, ["high", "high", "game"], "dxgi, loader, SkyrimSE");
        fs::remove_dir_all(&root).unwrap();
    }
}

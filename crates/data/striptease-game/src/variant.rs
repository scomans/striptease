//! Game variants (Skyrim SE/AE and VR) and stores, as a data table (PLAN 4.5).

use std::path::Path;

use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
pub enum GameVariant {
    SkyrimSE,
    SkyrimVR,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
pub enum Store {
    Steam,
    Gog,
    Epic,
    Unknown,
}

impl GameVariant {
    pub const ALL: [GameVariant; 2] = [GameVariant::SkyrimSE, GameVariant::SkyrimVR];

    pub fn steam_app_id(self) -> u32 {
        match self {
            Self::SkyrimSE => 489830,
            Self::SkyrimVR => 611670,
        }
    }

    pub fn exe(self) -> &'static str {
        match self {
            Self::SkyrimSE => "SkyrimSE.exe",
            Self::SkyrimVR => "SkyrimVR.exe",
        }
    }

    pub fn launcher(self) -> &'static str {
        match self {
            Self::SkyrimSE => "SkyrimSELauncher.exe",
            Self::SkyrimVR => "SkyrimVR.exe",
        }
    }

    pub fn skse_loader(self) -> &'static str {
        match self {
            Self::SkyrimSE => "skse64_loader.exe",
            Self::SkyrimVR => "sksevr_loader.exe",
        }
    }

    /// `gameName` in `ModOrganizer.ini`.
    pub fn mo2_game_name(self) -> &'static str {
        match self {
            Self::SkyrimSE => "Skyrim Special Edition",
            Self::SkyrimVR => "Skyrim VR",
        }
    }

    pub fn from_mo2_game_name(name: &str) -> Option<Self> {
        Self::ALL
            .into_iter()
            .find(|v| v.mo2_game_name().eq_ignore_ascii_case(name.trim()))
    }

    /// Folder name below `Documents/My Games` and `AppData/Local`.
    pub fn my_games_folder(self, store: Store) -> &'static str {
        match (self, store) {
            (Self::SkyrimVR, _) => "Skyrim VR",
            (Self::SkyrimSE, Store::Gog) => "Skyrim Special Edition GOG",
            (Self::SkyrimSE, Store::Epic) => "Skyrim Special Edition EPIC",
            (Self::SkyrimSE, _) => "Skyrim Special Edition",
        }
    }

    pub fn ini_files(self) -> &'static [&'static str] {
        match self {
            Self::SkyrimSE => &["Skyrim.ini", "SkyrimPrefs.ini", "SkyrimCustom.ini"],
            Self::SkyrimVR => &["SkyrimVR.ini", "SkyrimPrefs.ini"],
        }
    }

    /// Plugins the game always loads (before `Skyrim.ccc` entries).
    pub fn main_plugins(self) -> &'static [&'static str] {
        const SE: &[&str] = &[
            "Skyrim.esm",
            "Update.esm",
            "Dawnguard.esm",
            "HearthFires.esm",
            "Dragonborn.esm",
        ];
        const VR: &[&str] = &[
            "Skyrim.esm",
            "Update.esm",
            "Dawnguard.esm",
            "HearthFires.esm",
            "Dragonborn.esm",
            "SkyrimVR.esm",
        ];
        match self {
            Self::SkyrimSE => SE,
            Self::SkyrimVR => VR,
        }
    }

    pub fn stores(self) -> &'static [Store] {
        match self {
            Self::SkyrimSE => &[Store::Steam, Store::Gog, Store::Epic],
            Self::SkyrimVR => &[Store::Steam],
        }
    }

    /// The variant of an instance: by the game name MO2 stores, else by the files in the
    /// game folder, else Skyrim SE.
    pub fn resolve(mo2_game_name: &str, game_dir: &Path) -> Self {
        Self::from_mo2_game_name(mo2_game_name)
            .or_else(|| Self::identify(game_dir))
            .unwrap_or(Self::SkyrimSE)
    }

    /// Detects the variant from the files in a game folder.
    pub fn identify(game_dir: &Path) -> Option<Self> {
        Self::ALL
            .into_iter()
            .find(|v| game_dir.join(v.exe()).is_file())
    }
}

impl Store {
    /// Detects the store from DRM/SDK files shipped next to the executable.
    pub fn identify(game_dir: &Path) -> Self {
        if game_dir.join("steam_api64.dll").is_file() {
            Self::Steam
        } else if game_dir.join("Galaxy64.dll").is_file() {
            Self::Gog
        } else if game_dir.join("EOSSDK-Win64-Shipping.dll").is_file() {
            Self::Epic
        } else {
            Self::Unknown
        }
    }

    /// `game_edition` in `ModOrganizer.ini` (values used by MO2's Skyrim SE plugin).
    pub fn mo2_edition(self) -> Option<&'static str> {
        match self {
            Self::Steam => Some("Steam"),
            Self::Gog => Some("GOG"),
            Self::Epic => Some("Epic Games"),
            Self::Unknown => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn table_lookups() {
        assert_eq!(
            GameVariant::from_mo2_game_name("skyrim special edition"),
            Some(GameVariant::SkyrimSE)
        );
        assert_eq!(
            GameVariant::SkyrimSE.my_games_folder(Store::Epic),
            "Skyrim Special Edition EPIC"
        );
        assert_eq!(GameVariant::SkyrimVR.stores(), &[Store::Steam]);
        assert!(
            GameVariant::SkyrimVR
                .main_plugins()
                .contains(&"SkyrimVR.esm")
        );
    }
}

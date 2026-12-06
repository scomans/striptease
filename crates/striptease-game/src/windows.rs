//! Windows: Steam path and GOG from the registry, Epic from launcher manifests.

use std::fs;
use std::path::PathBuf;

use winreg::RegKey;
use winreg::enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE};

use crate::{Env, GameInstall, GameVariant, Runner, Source, Store};

pub fn steam_path() -> Option<PathBuf> {
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let path: String = hkcu
        .open_subkey(r"Software\Valve\Steam")
        .ok()?
        .get_value("SteamPath")
        .ok()?;
    Some(PathBuf::from(path))
}

pub fn detect(env: &Env) -> Vec<GameInstall> {
    let mut out = gog();
    out.extend(epic(env));
    out
}

fn native(path: PathBuf, source: Source, store: Store) -> Option<GameInstall> {
    Some(GameInstall {
        variant: GameVariant::identify(&path)?,
        store,
        source,
        path,
        runner: Runner::Native,
    })
}

/// `HKLM\SOFTWARE\WOW6432Node\GOG.com\Games\<id>` with `path` and `gameName`.
fn gog() -> Vec<GameInstall> {
    let hklm = RegKey::predef(HKEY_LOCAL_MACHINE);
    let Ok(games) = hklm.open_subkey(r"SOFTWARE\WOW6432Node\GOG.com\Games") else {
        return Vec::new();
    };
    games
        .enum_keys()
        .flatten()
        .filter_map(|id| games.open_subkey(id).ok())
        .filter(|k| {
            k.get_value::<String, _>("gameName")
                .is_ok_and(|n| n.to_lowercase().contains("skyrim"))
        })
        .filter_map(|k| k.get_value::<String, _>("path").ok())
        .filter_map(|p| native(PathBuf::from(p), Source::GogRegistry, Store::Gog))
        .collect()
}

/// `%ProgramData%\Epic\EpicGamesLauncher\Data\Manifests\*.item` (JSON).
fn epic(env: &Env) -> Vec<GameInstall> {
    let Some(pd) = &env.program_data else {
        return Vec::new();
    };
    let Ok(entries) = fs::read_dir(pd.join(r"Epic\EpicGamesLauncher\Data\Manifests")) else {
        return Vec::new();
    };
    entries
        .flatten()
        .filter(|e| e.path().extension().is_some_and(|x| x == "item"))
        .filter_map(|e| serde_json::from_slice::<serde_json::Value>(&fs::read(e.path()).ok()?).ok())
        .filter_map(|v| v["InstallLocation"].as_str().map(PathBuf::from))
        .filter_map(|p| native(p, Source::EpicManifest, Store::Epic))
        .collect()
}

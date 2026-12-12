//! Steam: library folders and app manifests.

use std::fs;
use std::path::{Path, PathBuf};

use crate::vdf::{self, Vdf};
use crate::{Env, GameInstall, GameVariant, Runner, Source, Store};

/// Candidate Steam installation folders.
pub fn roots(env: &Env) -> Vec<PathBuf> {
    let mut roots = env.steam_roots.clone();
    if cfg!(windows) {
        #[cfg(windows)]
        roots.extend(crate::windows::steam_path());
        roots.push(PathBuf::from(r"C:\Program Files (x86)\Steam"));
    } else {
        roots.extend([
            env.data_dir.join("Steam"),
            env.home.join(".local/share/Steam"),
            env.home.join(".steam/steam"),
            env.home.join(".steam/root"),
            env.home
                .join(".var/app/com.valvesoftware.Steam/.local/share/Steam"),
            env.home.join("snap/steam/common/.local/share/Steam"),
        ]);
    }
    let mut seen = Vec::<PathBuf>::new();
    roots.retain(|r| {
        let canon = fs::canonicalize(r).unwrap_or_else(|_| r.clone());
        if !r.join("steamapps").is_dir() || seen.contains(&canon) {
            return false;
        }
        seen.push(canon);
        true
    });
    roots
}

fn read_vdf(path: &Path) -> Option<Vdf> {
    let bytes = fs::read(path).ok()?;
    Some(vdf::parse(&String::from_utf8_lossy(&bytes)))
}

/// All library folders listed by a Steam root (including the root itself).
pub fn libraries(root: &Path) -> Vec<PathBuf> {
    let mut libs = vec![root.to_path_buf()];
    if let Some(v) = read_vdf(&root.join("steamapps/libraryfolders.vdf"))
        && let Some(lf) = v.get("libraryfolders")
    {
        for (_, entry) in lf.entries() {
            if let Some(path) = entry.str("path") {
                let p = PathBuf::from(path);
                if !libs.contains(&p) {
                    libs.push(p);
                }
            }
        }
    }
    libs
}

/// Install folder of an app in a library, from its `appmanifest_<id>.acf`.
pub fn app_dir(library: &Path, app_id: u32) -> Option<PathBuf> {
    let acf = read_vdf(&library.join(format!("steamapps/appmanifest_{app_id}.acf")))?;
    let dir = acf.get("AppState")?.str("installdir")?;
    Some(library.join("steamapps/common").join(dir))
}

/// Whether Steam has a game update waiting for the install in `game_dir`
/// (`<library>/steamapps/common/<dir>`): `StateFlags` has "update required" set or the
/// manifest names a target build other than the installed one. `None` when the folder
/// is not a Steam install or the manifest cannot be read.
pub fn update_pending(game_dir: &Path, app_id: u32) -> Option<bool> {
    let steamapps = game_dir.parent()?.parent()?;
    let acf = read_vdf(&steamapps.join(format!("appmanifest_{app_id}.acf")))?;
    Some(manifest_update_pending(acf.get("AppState")?))
}

fn manifest_update_pending(state: &Vdf) -> bool {
    const UPDATE_REQUIRED: u32 = 2;
    let num = |key| {
        state
            .str(key)
            .and_then(|v| v.parse::<u64>().ok())
            .unwrap_or(0)
    };
    let flags = num("StateFlags") as u32;
    let target = num("TargetBuildID");
    flags & UPDATE_REQUIRED != 0 || (target != 0 && target != num("buildid"))
}

pub fn detect(env: &Env) -> Vec<GameInstall> {
    let mut out = Vec::new();
    for root in roots(env) {
        for lib in libraries(&root) {
            for variant in GameVariant::ALL {
                let Some(path) = app_dir(&lib, variant.steam_app_id()) else {
                    continue;
                };
                if !path.join(variant.exe()).is_file() {
                    continue;
                }
                let runner = if cfg!(windows) {
                    Runner::Native
                } else {
                    Runner::Proton {
                        prefix: lib.join(format!(
                            "steamapps/compatdata/{}/pfx",
                            variant.steam_app_id()
                        )),
                    }
                };
                out.push(GameInstall {
                    variant,
                    store: Store::Steam,
                    source: Source::Steam,
                    path,
                    runner,
                });
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testutil::*;

    #[test]
    fn finds_se_and_vr_across_libraries() {
        let root = tmp("steam");
        let steam = root.join("Steam");
        let lib2 = root.join("Library2");
        write(
            &steam.join("steamapps/libraryfolders.vdf"),
            &format!(
                "\"libraryfolders\" {{ \"0\" {{ \"path\" \"{}\" }} \"1\" {{ \"path\" \"{}\" }} }}",
                escaped(&steam),
                escaped(&lib2)
            ),
        );
        write(
            &lib2.join("steamapps/appmanifest_489830.acf"),
            "\"AppState\" { \"appid\" \"489830\" \"installdir\" \"Skyrim Special Edition\" }",
        );
        write(
            &lib2.join("steamapps/common/Skyrim Special Edition/SkyrimSE.exe"),
            "",
        );
        write(
            &steam.join("steamapps/appmanifest_611670.acf"),
            "\"AppState\" { \"installdir\" \"SkyrimVR\" }",
        );
        write(&steam.join("steamapps/common/SkyrimVR/SkyrimVR.exe"), "");
        // Manifest without files on disk: ignored.
        write(
            &steam.join("steamapps/appmanifest_489830.acf"),
            "\"AppState\" { \"installdir\" \"Gone\" }",
        );

        let env = Env {
            steam_roots: vec![steam.clone()],
            ..Env::default()
        };
        let mut found = detect(&env);
        found.sort_by_key(|g| g.variant.steam_app_id());
        assert_eq!(found.len(), 2);
        assert_eq!(found[0].variant, GameVariant::SkyrimSE);
        assert_eq!(
            found[0].path,
            lib2.join("steamapps/common/Skyrim Special Edition")
        );
        assert_eq!(found[1].variant, GameVariant::SkyrimVR);
        if !cfg!(windows) {
            assert_eq!(
                found[0].prefix(),
                Some(lib2.join("steamapps/compatdata/489830/pfx").as_path())
            );
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn detects_pending_updates() {
        let pending = |body: &str| {
            let v = vdf::parse(&format!("\"AppState\" {{ {body} }}"));
            manifest_update_pending(v.get("AppState").unwrap())
        };
        assert!(!pending(
            r#""StateFlags" "4" "buildid" "10" "TargetBuildID" "0""#
        ));
        assert!(pending(
            r#""StateFlags" "6" "buildid" "10" "TargetBuildID" "0""#
        ));
        assert!(pending(
            r#""StateFlags" "4" "buildid" "10" "TargetBuildID" "11""#
        ));
        assert!(!pending(
            r#""StateFlags" "4" "buildid" "10" "TargetBuildID" "10""#
        ));
    }
}

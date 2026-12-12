//! Linux launchers: Heroic (GOG, Epic), Lutris and Bottles; Wine prefix helpers.

use std::fs;
use std::path::{Path, PathBuf};

use serde_json::Value;

use crate::{Env, GameInstall, GameVariant, Runner, Source, Store};

/// The user folder inside a Wine prefix (`drive_c/users/<name>`). Proton and umu use
/// `steamuser`; plain Wine prefixes use the login name.
pub fn prefix_user_dir(prefix: &Path, env: &Env) -> Option<PathBuf> {
    let users = prefix.join("drive_c/users");
    let steamuser = users.join("steamuser");
    if steamuser.is_dir() {
        return Some(steamuser);
    }
    if let Some(user) = &env.user {
        let p = users.join(user);
        if p.is_dir() {
            return Some(p);
        }
    }
    let other = fs::read_dir(&users).ok().and_then(|it| {
        it.flatten()
            .map(|e| e.path())
            .find(|p| p.is_dir() && p.file_name().is_some_and(|n| n != "Public"))
    });
    Some(other.unwrap_or(steamuser))
}

pub fn detect(env: &Env) -> Vec<GameInstall> {
    let mut out = heroic(env);
    out.extend(lutris(env));
    out.extend(bottles(env));
    out
}

fn read_json(path: &Path) -> Option<Value> {
    serde_json::from_slice(&fs::read(path).ok()?).ok()
}

fn install(path: PathBuf, source: Source, store: Store, runner: Runner) -> Option<GameInstall> {
    let variant = GameVariant::identify(&path)?;
    let store = match Store::identify(&path) {
        Store::Unknown => store,
        detected => detected,
    };
    Some(GameInstall {
        variant,
        store,
        source,
        path,
        runner,
    })
}

// ----- Heroic ------------------------------------------------------------------------

fn heroic_dirs(env: &Env) -> Vec<PathBuf> {
    [
        env.config_dir.join("heroic"),
        env.home
            .join(".var/app/com.heroicgameslauncher.hgl/config/heroic"),
    ]
    .into_iter()
    .filter(|p| p.is_dir())
    .collect()
}

/// Wine/Proton settings Heroic stores per game in `GamesConfig/<appName>.json`.
fn heroic_runner(dir: &Path, app_name: &str) -> Runner {
    let cfg = read_json(&dir.join("GamesConfig").join(format!("{app_name}.json")));
    let game = cfg.as_ref().and_then(|c| c.get(app_name));
    fn s(v: Option<&Value>) -> Option<&str> {
        v.and_then(Value::as_str).filter(|s| !s.is_empty())
    }
    Runner::Heroic {
        prefix: s(game.and_then(|g| g.get("winePrefix"))).map(PathBuf::from),
        wine: s(game.and_then(|g| g.pointer("/wineVersion/bin"))).map(PathBuf::from),
        wine_type: s(game.and_then(|g| g.pointer("/wineVersion/type"))).map(str::to_string),
    }
}

fn heroic(env: &Env) -> Vec<GameInstall> {
    let mut out = Vec::new();
    for dir in heroic_dirs(env) {
        // GOG: {"installed": [{"appName", "install_path", "platform"}]}
        if let Some(v) = read_json(&dir.join("gog_store/installed.json")) {
            for g in v["installed"].as_array().into_iter().flatten() {
                let (Some(app), Some(path)) = (g["appName"].as_str(), g["install_path"].as_str())
                else {
                    continue;
                };
                if g["platform"].as_str().is_some_and(|p| p != "windows") {
                    continue;
                }
                out.extend(install(
                    path.into(),
                    Source::Heroic,
                    Store::Gog,
                    heroic_runner(&dir, app),
                ));
            }
        }
        // Epic via Legendary: {"<appName>": {"install_path", "title"}}
        let legendary = [
            dir.join("legendaryConfig/legendary/installed.json"),
            env.config_dir.join("legendary/installed.json"),
        ];
        for file in legendary {
            let Some(Value::Object(map)) = read_json(&file) else {
                continue;
            };
            for (app, g) in map {
                let Some(path) = g["install_path"].as_str() else {
                    continue;
                };
                out.extend(install(
                    path.into(),
                    Source::Heroic,
                    Store::Epic,
                    heroic_runner(&dir, &app),
                ));
            }
        }
    }
    out
}

// ----- Lutris ------------------------------------------------------------------------

/// Extracts `key: value` scalars below a top-level section of a simple YAML file.
fn yaml_value(text: &str, section: &str, key: &str) -> Option<String> {
    let mut in_section = false;
    for line in text.lines() {
        if line.trim().is_empty() || line.trim_start().starts_with('#') {
            continue;
        }
        let indented = line.starts_with(' ') || line.starts_with('\t');
        if !indented {
            in_section = line.trim_end() == format!("{section}:");
            continue;
        }
        if in_section
            && let Some((k, v)) = line.trim().split_once(':')
            && k.trim() == key
        {
            let v = v.trim().trim_matches(|c| c == '\'' || c == '"');
            return (!v.is_empty()).then(|| v.to_string());
        }
    }
    None
}

fn lutris(env: &Env) -> Vec<GameInstall> {
    let dirs = [
        env.data_dir.join("lutris/games"),
        env.config_dir.join("lutris/games"),
        env.home
            .join(".var/app/net.lutris.Lutris/data/lutris/games"),
    ];
    let mut out = Vec::new();
    for dir in dirs {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for e in entries.flatten() {
            let path = e.path();
            if path.extension().is_none_or(|x| x != "yml") {
                continue;
            }
            let Ok(text) = fs::read_to_string(&path) else {
                continue;
            };
            let Some(exe) = yaml_value(&text, "game", "exe") else {
                continue;
            };
            let prefix = yaml_value(&text, "game", "prefix").map(PathBuf::from);
            let exe = PathBuf::from(exe);
            let exe = if exe.is_relative() {
                prefix.as_deref().map_or(exe.clone(), |p| p.join(&exe))
            } else {
                exe
            };
            let Some(game_dir) = exe.parent() else {
                continue;
            };
            out.extend(install(
                game_dir.to_path_buf(),
                Source::Lutris,
                Store::Unknown,
                Runner::Lutris {
                    prefix,
                    wine_version: yaml_value(&text, "wine", "version"),
                },
            ));
        }
    }
    out
}

// ----- Bottles (best effort) ---------------------------------------------------------

const BOTTLE_GAME_DIRS: &[&str] = &[
    "drive_c/Program Files (x86)/Steam/steamapps/common/Skyrim Special Edition",
    "drive_c/Program Files (x86)/Steam/steamapps/common/SkyrimVR",
    "drive_c/GOG Games/Skyrim Anniversary Edition",
    "drive_c/Program Files/Epic Games/SkyrimAE",
];

fn bottles(env: &Env) -> Vec<GameInstall> {
    let roots = [
        env.data_dir.join("bottles/bottles"),
        env.home
            .join(".var/app/com.usebottles.bottles/data/bottles/bottles"),
    ];
    let mut out = Vec::new();
    for root in roots {
        let Ok(entries) = fs::read_dir(&root) else {
            continue;
        };
        for e in entries.flatten() {
            let bottle = e.path();
            let Ok(text) = fs::read_to_string(bottle.join("bottle.yml")) else {
                continue;
            };
            let runner = text
                .lines()
                .find_map(|l| l.strip_prefix("Runner:"))
                .map(|r| r.trim().to_string())
                .filter(|r| !r.is_empty());
            // Programs added in Bottles: `path: /…/SkyrimSELauncher.exe`.
            let mut candidates: Vec<PathBuf> = text
                .lines()
                .filter_map(|l| l.trim().strip_prefix("path:"))
                .map(|p| PathBuf::from(p.trim().trim_matches(|c| c == '\'' || c == '"')))
                .filter(|p| p.extension().is_some_and(|x| x.eq_ignore_ascii_case("exe")))
                .filter_map(|p| p.parent().map(Path::to_path_buf))
                .collect();
            candidates.extend(BOTTLE_GAME_DIRS.iter().map(|d| bottle.join(d)));
            for dir in candidates {
                out.extend(install(
                    dir,
                    Source::Bottles,
                    Store::Unknown,
                    Runner::Bottles {
                        bottle: bottle.clone(),
                        runner: runner.clone(),
                    },
                ));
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
    fn detects_heroic_lutris_and_bottles() {
        let root = tmp("linux");
        let env = Env {
            home: root.join("home"),
            config_dir: root.join("config"),
            data_dir: root.join("data"),
            ..Env::default()
        };
        // Heroic GOG
        let gog = root.join("Games/Skyrim AE");
        write(&gog.join("SkyrimSE.exe"), "");
        write(&gog.join("Galaxy64.dll"), "");
        write(
            &env.config_dir.join("heroic/gog_store/installed.json"),
            &format!(
                r#"{{"installed":[{{"appName":"1711230643","platform":"windows","install_path":"{}"}}]}}"#,
                escaped(&gog)
            ),
        );
        write(
            &env.config_dir.join("heroic/GamesConfig/1711230643.json"),
            r#"{"1711230643":{"winePrefix":"/pfx/skyrim","wineVersion":{"bin":"/proton/proton","type":"proton"}}}"#,
        );
        // Heroic Epic
        let epic = root.join("Games/SkyrimEpic");
        write(&epic.join("SkyrimSE.exe"), "");
        write(
            &env.config_dir
                .join("heroic/legendaryConfig/legendary/installed.json"),
            &format!(
                r#"{{"ac82db":{{"install_path":"{}","title":"Skyrim"}}}}"#,
                escaped(&epic)
            ),
        );
        // Lutris
        let lutris_game = root.join("lutris-pfx/drive_c/Skyrim");
        write(&lutris_game.join("SkyrimSE.exe"), "");
        write(&lutris_game.join("steam_api64.dll"), "");
        write(
            &env.data_dir.join("lutris/games/skyrim-123.yml"),
            &format!(
                "game:\n  exe: {}\n  prefix: '{}'\nwine:\n  version: lutris-GE-Proton8\n",
                lutris_game.join("SkyrimSELauncher.exe").display(),
                root.join("lutris-pfx").display()
            ),
        );
        // Bottles
        let bottle = env.data_dir.join("bottles/bottles/Skyrim");
        write(
            &bottle.join("bottle.yml"),
            "Name: Skyrim\nRunner: soda-9.0\n",
        );
        write(&bottle.join(BOTTLE_GAME_DIRS[1]).join("SkyrimVR.exe"), "");

        let found = detect(&env);
        assert_eq!(found.len(), 4, "{found:#?}");
        let gog_found = found.iter().find(|g| g.path == gog).unwrap();
        assert_eq!(gog_found.store, Store::Gog);
        assert_eq!(gog_found.prefix(), Some(Path::new("/pfx/skyrim")));
        assert!(
            matches!(&gog_found.runner, Runner::Heroic { wine_type: Some(t), .. } if t == "proton")
        );
        let epic_found = found.iter().find(|g| g.path == epic).unwrap();
        assert_eq!(epic_found.store, Store::Epic);
        assert_eq!(epic_found.prefix(), None);
        let l = found.iter().find(|g| g.source == Source::Lutris).unwrap();
        assert_eq!(l.store, Store::Steam);
        assert!(
            matches!(&l.runner, Runner::Lutris { wine_version: Some(v), .. } if v == "lutris-GE-Proton8")
        );
        assert_eq!(l.prefix(), Some(root.join("lutris-pfx").as_path()));
        let b = found.iter().find(|g| g.source == Source::Bottles).unwrap();
        assert_eq!(b.variant, GameVariant::SkyrimVR);
        assert_eq!(b.prefix(), Some(bottle.as_path()));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn yaml_scalar_lookup() {
        let y = "game:\n  exe: a.exe\n  args: ''\nsystem:\n  exe: wrong\n";
        assert_eq!(yaml_value(y, "game", "exe").as_deref(), Some("a.exe"));
        assert_eq!(yaml_value(y, "game", "args"), None);
        assert_eq!(yaml_value(y, "wine", "version"), None);
    }
}

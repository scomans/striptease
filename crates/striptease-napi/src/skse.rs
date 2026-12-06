//! SKSE report over a loaded profile (M0 spike, kept for the MCP tool).

use std::collections::BTreeMap;
use std::path::PathBuf;

use serde_json::{Value, json};
use striptease_index::LoadedProfile;
use striptease_skse::{PluginInfo, compatibility};

pub fn report(p: &LoadedProfile) -> Result<Value, String> {
    let game = &p.instance.game_path;
    let runtime = striptease_skse::file_version(&game.join("SkyrimSE.exe"))
        .map_err(|e| e.to_string())?
        .ok_or("SkyrimSE.exe has no version resource")?;
    let skse = striptease_skse::installed_skse_runtimes(game);
    let tree = &p.tree;
    let has_al = tree.contains(&format!("skse/plugins/{}", runtime.address_library_file()));

    let dlls: Vec<(String, PathBuf, String)> = tree
        .lookup("skse/plugins")
        .map(|d| tree.children(d))
        .unwrap_or_default()
        .iter()
        .filter(|&&n| !tree.is_dir(n) && tree.name(n).to_lowercase().ends_with(".dll"))
        .filter_map(|&n| {
            let origin = tree.winner(n)?;
            let rel = tree.path(n);
            Some((
                tree.origins[origin as usize].name.clone(),
                p.origin_dir(origin).join(&rel),
                rel,
            ))
        })
        .collect();
    let paths: Vec<PathBuf> = dlls.iter().map(|(_, p, _)| p.clone()).collect();
    let infos = striptease_skse::analyze_many(&paths);

    let mut counts: BTreeMap<String, u32> = BTreeMap::new();
    let mut plugins = Vec::with_capacity(dlls.len());
    for ((origin, _, rel), info) in dlls.iter().zip(infos) {
        let (state, name, info_json) = match info {
            Ok(info) => {
                let state = format!("{:?}", compatibility(&info, runtime, has_al));
                let name = match &info {
                    PluginInfo::Versioned { data, .. } if !data.name.is_empty() => {
                        data.name.clone()
                    }
                    _ => rel.rsplit('/').next().unwrap_or(rel).to_string(),
                };
                (
                    state,
                    name,
                    serde_json::to_value(&info).unwrap_or(Value::Null),
                )
            }
            Err(e) => (
                "Error".to_string(),
                rel.clone(),
                json!({ "error": e.to_string() }),
            ),
        };
        *counts.entry(state.clone()).or_default() += 1;
        plugins.push(
            json!({ "name": name, "mod": origin, "file": rel, "state": state, "info": info_json }),
        );
    }
    Ok(json!({
        "gameRuntime": runtime.to_string(),
        "skseRuntimes": skse.iter().map(ToString::to_string).collect::<Vec<_>>(),
        "skseMatchesGame": skse.contains(&runtime),
        "addressLibraryFile": runtime.address_library_file(),
        "addressLibraryPresent": has_al,
        "counts": counts,
        "plugins": plugins,
    }))
}

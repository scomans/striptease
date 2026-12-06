//! Node-API bindings loaded by the Electron utility process.
//!
//! M0: synchronous functions returning JSON values. Long-running calls move to
//! `AsyncTask` / worker threads in Phase 1.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::time::Instant;

use napi::bindgen_prelude::Buffer;
use napi_derive::napi;
use serde_json::{Value, json};
use striptease_core::Instance;
use striptease_skse::{PluginInfo, compatibility};
use striptease_tree::{FileTree, OriginSource};

fn err(e: impl std::fmt::Display) -> napi::Error {
    napi::Error::from_reason(e.to_string())
}

fn open(dir: &str, profile: Option<String>) -> napi::Result<(Instance, String)> {
    let instance = Instance::open(dir).map_err(err)?;
    let profile = profile
        .or_else(|| instance.selected_profile.clone())
        .ok_or_else(|| err("no profile selected"))?;
    Ok((instance, profile))
}

fn build_tree(instance: &Instance, profile: &str) -> napi::Result<(FileTree, Value)> {
    let t0 = Instant::now();
    let mods = instance.mod_list(profile).map_err(err)?;
    let active: Vec<(String, PathBuf)> = mods
        .iter()
        .filter(|m| m.is_active())
        .map(|m| (m.name.clone(), instance.mod_path(&m.name)))
        .chain(std::iter::once((
            "Overwrite".to_string(),
            instance.overwrite_dir.clone(),
        )))
        .collect();
    let sources: Vec<OriginSource<'_>> = active
        .iter()
        .map(|(n, d)| OriginSource { name: n, dir: d })
        .collect();
    let (tree, stats) = FileTree::build(&sources);
    let stats = json!({
        "profile": profile,
        "mods": mods.len(),
        "activeMods": active.len() - 1,
        "filesScanned": stats.files_scanned,
        "uniquePaths": tree.files.len(),
        "conflictedPaths": tree.conflicted_files().count(),
        "scanMs": stats.scan.as_secs_f64() * 1000.0,
        "mergeMs": stats.merge.as_secs_f64() * 1000.0,
        "totalMs": t0.elapsed().as_secs_f64() * 1000.0,
    });
    Ok((tree, stats))
}

/// Returns the addon version; used as a smoke test by the IPC layer.
#[napi]
pub fn version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

#[napi]
pub fn instance_summary(dir: String) -> napi::Result<Value> {
    let instance = Instance::open(&dir).map_err(err)?;
    let profiles = instance.profiles().map_err(err)?;
    let mut v = serde_json::to_value(&instance).map_err(err)?;
    v["profiles"] = json!(profiles);
    Ok(v)
}

#[napi]
pub fn tree_stats(dir: String, profile: Option<String>) -> napi::Result<Value> {
    let (instance, profile) = open(&dir, profile)?;
    Ok(build_tree(&instance, &profile)?.1)
}

/// SKSE compatibility of all winning DLLs under `SKSE/Plugins` against the installed game.
#[napi]
pub fn skse_report(dir: String, profile: Option<String>) -> napi::Result<Value> {
    let (instance, profile) = open(&dir, profile)?;
    let runtime = striptease_skse::file_version(&instance.game_path.join("SkyrimSE.exe"))
        .map_err(err)?
        .ok_or_else(|| err("SkyrimSE.exe has no version resource"))?;
    let skse = striptease_skse::installed_skse_runtimes(&instance.game_path);
    let (tree, _) = build_tree(&instance, &profile)?;
    let has_al = tree
        .files
        .contains_key(format!("skse/plugins/{}", runtime.address_library_file()).as_str());

    let dlls: Vec<(String, PathBuf, String)> = tree
        .files
        .iter()
        .filter(|(k, _)| {
            k.starts_with("skse/plugins/") && k.ends_with(".dll") && k.matches('/').count() == 2
        })
        .map(|(_, e)| {
            let origin = tree.origins[e.winner() as usize].name.clone();
            let base = if origin == "Overwrite" {
                instance.overwrite_dir.clone()
            } else {
                instance.mod_path(&origin)
            };
            let path = base.join(&*e.display_path);
            (origin, path, e.display_path.to_string())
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

/// Synthetic list slice of `rows` × 64 bytes, used to measure IPC throughput.
#[napi]
pub fn bench_slice(rows: u32) -> Buffer {
    let mut v = vec![0u8; rows as usize * 64];
    for (i, chunk) in v.chunks_mut(64).enumerate() {
        chunk[..4].copy_from_slice(&(i as u32).to_le_bytes());
    }
    v.into()
}

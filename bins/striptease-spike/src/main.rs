//! M0 feasibility spikes against a real MO2 instance.
//!
//! Usage:
//!   striptease-spike instance <instance-dir>
//!   striptease-spike tree <instance-dir> [profile]
//!   striptease-spike skse <instance-dir> [profile] [--target 1.6.1179]

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::time::Instant;

use anyhow::{Context, Result, bail};
use striptease_core::Instance;
use striptease_skse::{Compatibility, PluginInfo, RuntimeVersion, compatibility};
use striptease_tree::{FileTree, OriginSource};

fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let (cmd, rest) = args.split_first().context("missing command")?;
    let dir = rest.first().context("missing instance directory")?;
    let instance = Instance::open(dir)?;
    let profile = rest
        .get(1)
        .filter(|a| !a.starts_with("--"))
        .cloned()
        .or_else(|| instance.selected_profile.clone())
        .context("no profile given and none selected")?;
    match cmd.as_str() {
        "instance" => cmd_instance(&instance),
        "tree" => cmd_tree(&instance, &profile).map(|_| ()),
        "skse" => {
            let target = rest
                .iter()
                .position(|a| a == "--target")
                .and_then(|i| rest.get(i + 1))
                .map(|s| parse_version(s))
                .transpose()?;
            cmd_skse(&instance, &profile, target)
        }
        other => bail!("unknown command: {other}"),
    }
}

fn parse_version(s: &str) -> Result<RuntimeVersion> {
    let parts: Vec<u32> = s.split('.').map(str::parse).collect::<Result<_, _>>()?;
    let get = |i: usize| parts.get(i).copied().unwrap_or(0);
    Ok(RuntimeVersion::new(get(0), get(1), get(2), get(3)))
}

fn cmd_instance(instance: &Instance) -> Result<()> {
    println!("{}", serde_json::to_string_pretty(instance)?);
    println!("profiles: {:?}", instance.profiles()?);
    Ok(())
}

fn cmd_tree(instance: &Instance, profile: &str) -> Result<FileTree> {
    let t0 = Instant::now();
    let mods = instance.mod_list(profile)?;
    let parse = t0.elapsed();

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

    let conflicted = tree.conflicted_files().count();
    println!("profile            {profile}");
    println!(
        "mods in list       {} ({} active)",
        mods.len(),
        active.len() - 1
    );
    println!("modlist parse      {parse:?}");
    println!(
        "scan (parallel)    {:?} for {} files",
        stats.scan, stats.files_scanned
    );
    println!(
        "merge              {:?} -> {} unique paths",
        stats.merge,
        tree.files.len()
    );
    println!("conflicted paths   {conflicted}");
    println!("total              {:?}", t0.elapsed());

    let mut summary: Vec<(usize, (u32, u32))> =
        tree.conflict_summary().into_iter().enumerate().collect();
    summary.sort_by_key(|(_, (w, l))| std::cmp::Reverse(w + l));
    println!("\ntop conflicting origins (wins / losses):");
    for (id, (w, l)) in summary.iter().take(10) {
        println!("  {:>6} / {:<6} {}", w, l, tree.origins[*id].name);
    }
    Ok(tree)
}

fn cmd_skse(instance: &Instance, profile: &str, target: Option<RuntimeVersion>) -> Result<()> {
    let game_exe = instance.game_path.join("SkyrimSE.exe");
    let runtime =
        striptease_skse::file_version(&game_exe)?.context("no version resource in SkyrimSE.exe")?;
    let tree = cmd_tree(instance, profile)?;

    let t0 = Instant::now();
    let dlls: Vec<(String, PathBuf, String)> = tree
        .files
        .iter()
        .filter(|(key, _)| {
            key.starts_with("skse/plugins/")
                && key.ends_with(".dll")
                && key.matches('/').count() == 2
        })
        .map(|(_, e)| {
            let origin = &tree.origins[e.winner() as usize].name;
            let dir = if origin == "Overwrite" {
                instance.overwrite_dir.clone()
            } else {
                instance.mod_path(origin)
            };
            (
                origin.clone(),
                dir.join(&*e.display_path),
                e.display_path.to_string(),
            )
        })
        .collect();
    let paths: Vec<PathBuf> = dlls.iter().map(|(_, p, _)| p.clone()).collect();
    let infos = striptease_skse::analyze_many(&paths);
    let analyze = t0.elapsed();

    let report = |runtime: RuntimeVersion| {
        let has_al = tree
            .files
            .contains_key(format!("skse/plugins/{}", runtime.address_library_file()).as_str());
        let mut by_state: BTreeMap<String, Vec<String>> = BTreeMap::new();
        for ((origin, _, rel), info) in dlls.iter().zip(&infos) {
            let (state, label) = match info {
                Ok(info) => {
                    let name = match info {
                        PluginInfo::Versioned { data, .. } if !data.name.is_empty() => {
                            data.name.clone()
                        }
                        _ => rel.rsplit('/').next().unwrap_or(rel).to_string(),
                    };
                    (format!("{:?}", compatibility(info, runtime, has_al)), name)
                }
                Err(e) => ("Error".to_string(), format!("{rel}: {e}")),
            };
            by_state
                .entry(state)
                .or_default()
                .push(format!("{label}  [{origin}]"));
        }
        (has_al, by_state)
    };

    let skse = striptease_skse::installed_skse_runtimes(&instance.game_path);
    println!("\ngame runtime       {runtime}");
    let skse_ok = skse.contains(&runtime);
    println!(
        "skse runtimes      {:?}{}",
        skse.iter().map(ToString::to_string).collect::<Vec<_>>(),
        if skse_ok {
            ""
        } else {
            "  -> NO SKSE BUILD FOR THIS GAME VERSION"
        }
    );
    println!("analyzed           {} DLLs in {analyze:?}", dlls.len());
    let (has_al, current) = report(runtime);
    println!(
        "address library    {}",
        if has_al { "present" } else { "MISSING" }
    );
    for (state, list) in &current {
        println!("  {state:<22} {}", list.len());
    }
    if let Some(list) = current.get(&format!("{:?}", Compatibility::Incompatible)) {
        println!("\nincompatible with {runtime}:");
        for l in list {
            println!("  - {l}");
        }
    }

    if let Some(target) = target {
        let (_, future) = report(target);
        let breaking: Vec<_> = future
            .get(&format!("{:?}", Compatibility::Incompatible))
            .into_iter()
            .flatten()
            .filter(|l| {
                !current
                    .get(&format!("{:?}", Compatibility::Incompatible))
                    .is_some_and(|c| c.contains(l))
            })
            .collect();
        println!(
            "\nwhat-if {target}: {} additional DLLs would break (address library for {target} is not installed yet)",
            breaking.len()
        );
        for l in breaking.iter().take(50) {
            println!("  - {l}");
        }
    }
    Ok(())
}

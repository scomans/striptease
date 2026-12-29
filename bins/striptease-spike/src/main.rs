//! M0 feasibility spikes against a real MO2 instance.
//!
//! Usage:
//!   striptease-spike instance <instance-dir>
//!   striptease-spike tree <instance-dir> [profile]
//!   striptease-spike skse <instance-dir> [profile] [--target 1.6.1179]
//!   striptease-spike games
//!   striptease-spike open <instance-dir> [profile] [--no-cache]   (Phase 1 loader)
//!   striptease-spike analyze <instance-dir> [profile] [--masterlist F] [--prelude F]
//!                    [--target next|1.6.1170]                         (Phase 2 analysis)

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::time::Instant;

use anyhow::{Context, Result, bail};
use striptease_core::Instance;
use striptease_skse::report::{SkseState, state_for};
use striptease_skse::{PluginInfo, RuntimeVersion};
use striptease_tree::{FileTree, OriginSource, OriginSummary, ROOT};

fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let (cmd, rest) = args.split_first().context("missing command")?;
    if cmd == "games" {
        let env = striptease_game::Env::from_system();
        for g in striptease_game::detect(&env) {
            println!("{}", serde_json::to_string(&g)?);
            println!("  saves: {:?}", g.saves_dir(&env));
        }
        return Ok(());
    }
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
        "open" => {
            let opts = striptease_index::OpenOptions {
                use_cache: !rest.iter().any(|a| a == "--no-cache"),
            };
            let p = striptease_index::open_profile(dir.as_ref(), Some(&profile), opts)?;
            println!("{}", serde_json::to_string_pretty(&p.stats)?);
            println!("mods: {}", p.mods.len());
            Ok(())
        }
        "skse" => {
            let target = rest
                .iter()
                .position(|a| a == "--target")
                .and_then(|i| rest.get(i + 1))
                .map(|s| parse_version(s))
                .transpose()?;
            cmd_skse(&instance, &profile, target)
        }
        "analyze" => {
            let arg = |name: &str| {
                rest.iter()
                    .position(|a| a == name)
                    .and_then(|i| rest.get(i + 1))
                    .cloned()
            };
            let t0 = Instant::now();
            let p = striptease_index::open_profile(
                dir.as_ref(),
                Some(&profile),
                striptease_index::OpenOptions::default(),
            )?;
            let open_ms = t0.elapsed().as_secs_f64() * 1000.0;
            let a = striptease_analysis::analyze(
                &p,
                &striptease_analysis::AnalysisOptions {
                    masterlist: arg("--masterlist").map(PathBuf::from),
                    prelude: arg("--prelude").map(PathBuf::from),
                    language: "en".into(),
                },
            );
            println!(
                "open {open_ms:.1} ms, analysis {}",
                serde_json::to_string(&a.timings)?
            );
            println!("plugins: {}", serde_json::to_string(&a.plugins.stats)?);
            let problems: Vec<_> = a
                .plugins
                .plugins
                .iter()
                .filter(|p| p.has_problem())
                .collect();
            println!("plugins with problems: {}", problems.len());
            for p in problems.iter().take(5) {
                println!(
                    "  {} missing={:?} late={:?} err={:?}",
                    p.name, p.missing_masters, p.late_masters, p.error
                );
            }
            let report = a
                .skse_report(arg("--target").as_deref())
                .map_err(anyhow::Error::msg)?;
            println!(
                "skse: game {:?}, skse {:?}, AL {:?} present={}, counts {:?}",
                report.game_runtime,
                report.skse_runtimes,
                report.address_library_file,
                report.address_library_present,
                report.counts
            );
            println!("  broken mods now: {}", report.broken_mods.len());
            if let Some(t) = &report.target {
                println!(
                    "  target {} ({}): {} mods break, counts {:?}",
                    t.runtime,
                    if t.unknown_future {
                        "next update"
                    } else {
                        "known"
                    },
                    report.breaking_mods.len(),
                    report.target_counts
                );
            }
            println!("  candidate targets: {:?}", report.candidate_targets);
            for d in report.dlls.iter().filter(|d| d.error.is_some()).take(3) {
                println!("  error: {} ({}): {:?}", d.file, d.mod_name, d.error);
            }
            match &a.loot {
                Ok(l) => {
                    let dirty = l.plugins.iter().filter(|p| !p.dirty.is_empty()).count();
                    let warn = l
                        .plugins
                        .iter()
                        .filter(|p| p.worst() >= Some(striptease_loot::Severity::Warn))
                        .count();
                    println!(
                        "loot: {:.0} ms, {} general, {} plugins with entries, {dirty} dirty, {warn} warn/error",
                        l.elapsed_ms,
                        l.general.len(),
                        l.plugins.len()
                    );
                }
                Err(e) => println!("loot: {e}"),
            }
            println!("whiteouts in overwrite: {}", a.whiteouts.len());
            let flagged = a
                .mods
                .iter()
                .filter(|m| m.plugin_problem || m.skse.is_some_and(|s| s.is_broken()) || m.dirty)
                .count();
            println!(
                "mods with findings: {flagged}; fully overwritten: {}",
                a.mods.iter().filter(|m| m.fully_overwritten).count()
            );
            Ok(())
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

    let conflicted = tree.conflicts().files().count();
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
        tree.files().count()
    );
    println!("conflicted paths   {conflicted}");
    println!("total              {:?}", t0.elapsed());

    let mut summary: Vec<(usize, OriginSummary)> =
        tree.conflicts().summary().into_iter().enumerate().collect();
    summary.sort_by_key(|(_, s)| std::cmp::Reverse(s.winning + s.losing));
    println!("\ntop conflicting origins (wins / losses):");
    for (id, s) in summary.iter().take(10) {
        println!(
            "  {:>6} / {:<6} {}",
            s.winning,
            s.losing,
            tree.origins().name(*id as u32)
        );
    }
    Ok(tree)
}

fn cmd_skse(instance: &Instance, profile: &str, target: Option<RuntimeVersion>) -> Result<()> {
    let game_exe = instance.game_path.join("SkyrimSE.exe");
    let runtime =
        striptease_skse::file_version(&game_exe)?.context("no version resource in SkyrimSE.exe")?;
    let tree = cmd_tree(instance, profile)?;

    let t0 = Instant::now();
    let plugin_dir = tree.node(ROOT).lookup("skse/plugins");
    let dlls: Vec<(String, PathBuf, String)> = plugin_dir
        .map(|d| tree.node(d).children())
        .unwrap_or_default()
        .iter()
        .filter(|&&n| {
            !tree.node(n).is_dir() && tree.node(n).name().to_lowercase().ends_with(".dll")
        })
        .filter_map(|&n| {
            let origin = tree.origins().name(tree.node(n).winner()?);
            let dir = if origin == "Overwrite" {
                instance.overwrite_dir.clone()
            } else {
                instance.mod_path(origin)
            };
            let rel = tree.node(n).path();
            Some((origin.to_string(), dir.join(&rel), rel))
        })
        .collect();
    let paths: Vec<PathBuf> = dlls.iter().map(|(_, p, _)| p.clone()).collect();
    let infos = striptease_skse::analyze_many(&paths);
    let analyze = t0.elapsed();

    let report = |runtime: RuntimeVersion| {
        let has_al = tree
            .node(ROOT)
            .lookup(&format!("skse/plugins/{}", runtime.address_library_file()))
            .is_some();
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
                    (
                        format!("{:?}", state_for(info, runtime, false, has_al)),
                        name,
                    )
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

    let skse = striptease_skse::installed_skse_runtimes(
        &striptease_index::GameFolder::of_profile(instance, profile).top_files(),
    );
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
    if let Some(list) = current.get(&format!("{:?}", SkseState::Incompatible)) {
        println!("\nincompatible with {runtime}:");
        for l in list {
            println!("  - {l}");
        }
    }

    if let Some(target) = target {
        let (_, future) = report(target);
        let breaking: Vec<_> = future
            .get(&format!("{:?}", SkseState::Incompatible))
            .into_iter()
            .flatten()
            .filter(|l| {
                !current
                    .get(&format!("{:?}", SkseState::Incompatible))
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

//! Windows: runs a program of the instance with usvfs (the hooking VFS MO2 ships).
//!
//! `tool <instance> [--profile P] [--upper DIR] [--cwd DIR] -- <exe> [args…]`
//!
//! Mods are linked onto the game's `Data` folder in priority order (lowest first, so
//! higher ones win), the overwrite folder (or `--upper`) last with "create target" so new
//! files land there. The profile folder is linked onto the game's `AppData/Local` folder
//! (`plugins.txt`, `loadorder.txt`), and with `LocalSettings`/`LocalSaves` onto
//! `My Games` and its `Saves` folder, like MO2 does.

use std::path::{Path, PathBuf};
use std::process::ExitCode;

use anyhow::{Context, Result, bail};
use striptease_index::{GameFolder, OpenOptions, open_profile, virtual_path};
use striptease_usvfs::{Usvfs, flags};

pub fn main() -> ExitCode {
    match run() {
        Ok(code) => code,
        Err(e) => {
            eprintln!("striptease-launch: {e:#}");
            ExitCode::FAILURE
        }
    }
}

fn quote(arg: &str) -> String {
    if !arg.is_empty() && !arg.contains([' ', '\t', '"']) {
        return arg.to_string();
    }
    format!("\"{}\"", arg.replace('"', "\\\""))
}

/// `usvfs_x64.dll`: next to this binary, else from the MO2 installation of the instance.
fn find_dll(instance_root: &Path) -> Result<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(exe) = std::env::current_exe()
        && let Some(dir) = exe.parent()
    {
        candidates.push(dir.join("usvfs_x64.dll"));
    }
    candidates.push(instance_root.join("usvfs_x64.dll"));
    candidates.into_iter().find(|p| p.is_file()).context(
        "usvfs_x64.dll not found (neither next to striptease-launch nor in the instance folder)",
    )
}

fn run() -> Result<ExitCode> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let (cmd, rest) = args.split_first().context("missing command")?;
    if cmd != "tool" {
        bail!("on Windows only `tool` is supported");
    }
    let mut instance = None;
    let mut profile = None;
    let mut upper = None;
    let mut cwd = None;
    let mut affinity: Option<String> = None;
    let mut program: Vec<String> = Vec::new();
    let mut it = rest.iter();
    while let Some(a) = it.next() {
        match a.as_str() {
            "--profile" => profile = it.next().cloned(),
            "--upper" => upper = it.next().map(PathBuf::from),
            "--cwd" => cwd = it.next().map(PathBuf::from),
            "--affinity" => affinity = it.next().cloned(),
            "--steam-app-id" => {
                if let Some(id) = it.next() {
                    // SAFETY: single-threaded at this point.
                    unsafe { std::env::set_var("SteamAppId", id) };
                }
            }
            "--" => {
                program = it.by_ref().cloned().collect();
                break;
            }
            _ if instance.is_none() => instance = Some(PathBuf::from(a)),
            other => bail!("unexpected argument: {other}"),
        }
    }
    let instance = instance.context("missing instance directory")?;
    let (exe, exe_args) = program.split_first().context("missing program after --")?;
    let p = open_profile(&instance, profile.as_deref(), OpenOptions::default())?;
    let data = p.instance.game_path.join("Data");
    let vfs = Usvfs::create(
        &find_dll(&p.instance.root)?,
        &format!("striptease-{}", std::process::id()),
    )?;
    for o in p.tree.origins().ids() {
        if o == p.overwrite_origin {
            continue;
        }
        vfs.link_directory(&p.origin_dir(o), &data, flags::RECURSIVE)?;
    }
    // Root Builder: each mod's `Root/` folder also goes onto the game folder.
    for o in p.tree.origins().ids() {
        if o == p.overwrite_origin {
            continue;
        }
        let root = striptease_core::fsutil::join_case_insensitive(&p.origin_dir(o), "Root");
        if root.is_dir() {
            vfs.link_directory(&root, &p.instance.game_path, flags::RECURSIVE)?;
        }
    }
    let upper = upper.unwrap_or_else(|| p.instance.overwrite_dir.clone());
    // With an own upper folder (output mod, tool run) the overwrite folder's files still
    // belong to the setup: link them below the create target.
    if upper != p.instance.overwrite_dir && p.instance.overwrite_dir.is_dir() {
        vfs.link_directory(&p.instance.overwrite_dir, &data, flags::RECURSIVE)?;
    }
    std::fs::create_dir_all(&upper)?;
    vfs.link_directory(&upper, &data, flags::RECURSIVE | flags::CREATE_TARGET)?;

    let env = striptease_game::Env::from_system();
    if let Some(install) = striptease_game::install_for(&p.instance.game_path, &env) {
        let dir = p.instance.profile_dir(&p.profile);
        if let Some(local) = install.app_data_dir(&env) {
            vfs.link_directory(&dir, &local, 0)?;
        }
        let settings = p.instance.profile_settings(&p.profile);
        if let Some(my_games) = install.my_games_dir(&env) {
            if settings.local_settings {
                vfs.link_directory(&dir, &my_games, 0)?;
            }
            if settings.local_saves {
                let saves = dir.join("saves");
                std::fs::create_dir_all(&saves)?;
                vfs.link_directory(
                    &saves,
                    &my_games.join("Saves"),
                    flags::RECURSIVE | flags::CREATE_TARGET,
                )?;
            }
        }
    }

    let exe = virtual_path(&p.instance, &p.tree, Path::new(exe));
    let cwd = cwd
        .map(|c| virtual_path(&p.instance, &p.tree, &c))
        .or_else(|| exe.parent().map(PathBuf::from))
        .unwrap_or_else(|| p.instance.game_path.clone());
    // The start itself is not hooked and needs the file on disk. A program that a mod's
    // `Root/` folder provides still sees itself in the game folder: usvfs maps its path back.
    let exe = if exe.is_file() {
        exe
    } else {
        GameFolder::of_profile(&p.instance, &p.profile)
            .file(&exe)
            .unwrap_or(exe)
    };
    let mut line = quote(&exe.to_string_lossy());
    for a in exe_args {
        line.push(' ');
        line.push_str(&quote(a));
    }
    let mask = match &affinity {
        Some(list) => {
            let cpus =
                striptease_core::process::cpu::parse_cpu_list(list).map_err(anyhow::Error::msg)?;
            Some(striptease_core::process::cpu::cpu_mask(&cpus)).filter(|&m| m != 0)
        }
        None => None,
    };
    let pi = vfs.spawn_hooked(&exe, &line, &cwd)?;
    // The VFS lives as long as this process; wait for the program to end.
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{
        GetExitCodeProcess, INFINITE, SetProcessAffinityMask, WaitForSingleObject,
    };
    if let Some(mask) = mask {
        // SAFETY: valid process handle from CreateProcess. Children started later by the
        // program inherit the mask.
        unsafe { SetProcessAffinityMask(pi.process, mask as usize) };
    }
    let mut code = 0u32;
    // SAFETY: handles from CreateProcess, closed once.
    unsafe {
        WaitForSingleObject(pi.process, INFINITE);
        GetExitCodeProcess(pi.process, &mut code);
        CloseHandle(pi.thread);
        CloseHandle(pi.process);
    }
    Ok(ExitCode::from(code as u8))
}

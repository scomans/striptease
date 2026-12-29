//! Steam compatibility tool: one `striptease_<proton>` entry per installed Proton.
//!
//! Steam calls `<tool>/proton <verb> <command…>`. Our `proton` script forwards to
//! `striptease-launch steam`, which stages the instance, mounts the overlay, swaps the
//! Skyrim launcher for `skse64_loader.exe` and then runs the real Proton.
//!
//! Two variants (M0 compares them):
//! - inside (default): the manifest keeps `require_tool_appid`, so Steam starts us inside
//!   the Steam Linux Runtime container and we create the namespace there.
//! - outside: no `require_tool_appid`; we run on the host, create the namespace and then
//!   start the runtime container ourselves via its `_v2-entry-point`.

use std::fs;
use std::os::unix::fs::PermissionsExt as _;
use std::os::unix::process::CommandExt as _;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode};

use anyhow::{Context, Result, bail};

use striptease_index::GameFolder;

use super::{Opts, Prepared, exec_mounted, home, log, overlay_spec, prepare};

const TOOL_PREFIX: &str = "striptease_";
const LAUNCHER_NAMES: &[&str] = &["SkyrimSELauncher.exe"];
const MOUNT_VERBS: &[&str] = &["waitforexitandrun", "run"];

pub fn steam_root() -> Result<PathBuf> {
    [
        home().join(".local/share/Steam"),
        home().join(".steam/root"),
        home().join(".steam/steam"),
    ]
    .into_iter()
    .find(|p| p.join("steamapps").is_dir())
    .context("Steam installation not found")
}

/// All Steam library folders from `libraryfolders.vdf`.
fn libraries(root: &Path) -> Vec<PathBuf> {
    let mut libs = vec![root.to_path_buf()];
    if let Ok(text) = fs::read_to_string(root.join("steamapps/libraryfolders.vdf")) {
        for line in text.lines() {
            let parts: Vec<&str> = line.split('"').collect();
            // `"path"		"/some/dir"` → ["", "path", "\t\t", "/some/dir", ""]
            if parts.len() >= 4 && parts[1] == "path" {
                let p = PathBuf::from(parts[3].replace("\\\\", "\\"));
                if !libs.contains(&p) {
                    libs.push(p);
                }
            }
        }
    }
    libs.into_iter()
        .filter(|p| p.join("steamapps").is_dir())
        .collect()
}

/// Reads a `"key"  "value"` pair from a VDF/ACF file (first match, any depth).
fn vdf_value(text: &str, key: &str) -> Option<String> {
    text.lines().find_map(|line| {
        let parts: Vec<&str> = line.split('"').collect();
        (parts.len() >= 4 && parts[1] == key).then(|| parts[3].to_string())
    })
}

pub struct Proton {
    pub name: String,
    pub dir: PathBuf,
}

pub fn find_protons(root: &Path) -> Vec<Proton> {
    let mut found = Vec::new();
    let mut scan = |parent: PathBuf| {
        let Ok(entries) = fs::read_dir(&parent) else {
            return;
        };
        for e in entries.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            let dir = e.path();
            if name.starts_with(TOOL_PREFIX) || name.starts_with("mo2_") {
                continue;
            }
            if dir.join("proton").is_file() && dir.join("toolmanifest.vdf").is_file() {
                found.push(Proton { name, dir });
            }
        }
    };
    for lib in libraries(root) {
        scan(lib.join("steamapps/common"));
    }
    scan(root.join("compatibilitytools.d"));
    found.sort_by(|a, b| a.name.cmp(&b.name));
    found
}

/// Resolves a Steam app's install folder via its `appmanifest_<id>.acf`.
/// The folder can live in a different library than the manifest, so all are searched.
fn app_dir(root: &Path, appid: &str) -> Option<PathBuf> {
    let libs = libraries(root);
    let installdir = libs.iter().find_map(|lib| {
        let acf =
            fs::read_to_string(lib.join(format!("steamapps/appmanifest_{appid}.acf"))).ok()?;
        vdf_value(&acf, "installdir")
    })?;
    libs.iter()
        .map(|lib| lib.join("steamapps/common").join(&installdir))
        .find(|d| d.is_dir())
}

fn sanitize(name: &str) -> String {
    name.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() {
                c.to_ascii_lowercase()
            } else {
                '_'
            }
        })
        .collect()
}

fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// `install-compat-tool --instance DIR [--outside-container]`
/// Where `install-compat-tool` copies this binary (the runtime container shares $HOME).
pub fn installed_launcher_path() -> PathBuf {
    home().join(".local/share/striptease/bin/striptease-launch")
}

pub fn install(args: &[String]) -> Result<ExitCode> {
    let outside = args.iter().any(|a| a == "--outside-container");
    let instance = args
        .iter()
        .position(|a| a == "--instance")
        .and_then(|i| args.get(i + 1))
        .context("--instance DIR is required")?;
    let instance = fs::canonicalize(instance)?;
    let root = steam_root()?;
    let tools_dir = root.join("compatibilitytools.d");
    fs::create_dir_all(&tools_dir)?;

    // The binary must be reachable from inside the runtime container: $HOME is shared.
    let bin = installed_launcher_path();
    let bin_dir = bin
        .parent()
        .context("launcher path has no parent")?
        .to_path_buf();
    fs::create_dir_all(&bin_dir)?;
    let tmp = bin_dir.join(".striptease-launch.tmp");
    fs::copy(std::env::current_exe()?, &tmp)?;
    fs::rename(&tmp, &bin)?;

    for proton in find_protons(&root) {
        let id = format!("{TOOL_PREFIX}{}", sanitize(&proton.name));
        let dir = tools_dir.join(&id);
        fs::create_dir_all(&dir)?;

        let display = format!("S.T.R.I.P.T.E.A.S.E. ({})", proton.name);
        fs::write(
            dir.join("compatibilitytool.vdf"),
            format!(
                "\"compatibilitytools\"\n{{\n  \"compat_tools\"\n  {{\n    \"{id}\"\n    {{\n      \"install_path\" \".\"\n      \"display_name\" \"{display}\"\n      \"from_oslist\" \"windows\"\n      \"to_oslist\" \"linux\"\n    }}\n  }}\n}}\n"
            ),
        )?;

        // Derive the manifest from the Proton it wraps so session/runtime settings match.
        let manifest = fs::read_to_string(proton.dir.join("toolmanifest.vdf"))?;
        let runtime_appid = vdf_value(&manifest, "require_tool_appid");
        let manifest: String = manifest
            .lines()
            .filter(|l| !(outside && l.contains("\"require_tool_appid\"")))
            .map(|l| format!("{l}\n"))
            .collect();
        fs::write(dir.join("toolmanifest.vdf"), manifest)?;

        let mut cmd = format!(
            "exec {} steam --proton {} --instance {}",
            sh_quote(&bin.to_string_lossy()),
            sh_quote(&proton.dir.join("proton").to_string_lossy()),
            sh_quote(&instance.to_string_lossy())
        );
        if outside {
            let runtime = runtime_appid
                .as_deref()
                .and_then(|id| app_dir(&root, id))
                .context("runtime required by Proton is not installed")?;
            cmd.push_str(&format!(
                " --runtime {}",
                sh_quote(&runtime.to_string_lossy())
            ));
        }
        let script = dir.join("proton");
        fs::write(
            &script,
            format!(
                "#!/bin/sh\n# Generated by striptease-launch install-compat-tool\n{cmd} \"$@\"\n"
            ),
        )?;
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755))?;
        println!("installed {id} → {}", proton.dir.display());
    }
    println!(
        "restart Steam, then pick \"S.T.R.I.P.T.E.A.S.E. (…)\" under Properties → Compatibility"
    );
    Ok(ExitCode::SUCCESS)
}

/// Removes every `striptease_*` compatibility tool.
pub fn uninstall() -> Result<ExitCode> {
    let tools_dir = steam_root()?.join("compatibilitytools.d");
    for e in fs::read_dir(&tools_dir)?.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        if name.starts_with(TOOL_PREFIX) && e.path().join("compatibilitytool.vdf").is_file() {
            fs::remove_dir_all(e.path())?;
            println!("removed {name}");
        }
    }
    Ok(ExitCode::SUCCESS)
}

/// `steam --proton P --instance I [--runtime R] <verb> [command…]` (called by Steam).
pub fn compat_tool_entry(args: &[String]) -> Result<ExitCode> {
    let mut proton = None;
    let mut instance = None;
    let mut runtime = None;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--proton" => proton = args.get(i + 1).cloned(),
            "--instance" => instance = args.get(i + 1).cloned(),
            "--runtime" => runtime = args.get(i + 1).cloned(),
            _ => break,
        }
        i += 2;
    }
    let proton = proton.context("--proton missing")?;
    let instance = instance.context("--instance missing")?;
    let (verb, command) = args[i..].split_first().context("verb missing")?;
    let mut command = command.to_vec();
    log(&format!(
        "steam: verb={verb} command={command:?} runtime={runtime:?}"
    ));

    let mount = MOUNT_VERBS.contains(&verb.as_str());
    let request = launch_request(Path::new(&instance));
    let prepared = if mount {
        let opts = Opts {
            instance: instance.into(),
            profile: request.as_ref().and_then(|r| r.profile.clone()),
            ..Default::default()
        };
        let prepared = prepare(&opts)?;
        let exe = request.as_ref().and_then(|r| r.executable.clone());
        redirect_launcher(&mut command, &prepared, exe.as_deref());
        Some(prepared)
    } else {
        None
    };
    let upper = std::env::var_os("STRIPTEASE_UPPER")
        .map(PathBuf::from)
        .or_else(|| request.as_ref().and_then(|r| r.upper.clone()));

    let mut program: Vec<String> = Vec::new();
    if let Some(rt) = &runtime {
        program.push(
            Path::new(rt)
                .join("_v2-entry-point")
                .to_string_lossy()
                .into_owned(),
        );
        program.push(format!("--verb={verb}"));
        program.push("--".into());
    }
    program.push(proton.clone());
    program.push(verb.clone());
    program.extend(command);

    match prepared {
        // STRIPTEASE_UPPER redirects writes away from the overwrite folder (tests).
        Some(p) => exec_mounted(&overlay_spec(&p, upper), &program, &[], None),
        None => {
            let err = Command::new(&program[0]).args(&program[1..]).exec();
            bail!("exec {proton}: {err}")
        }
    }
}

/// What the app asked for when the user clicked "Play" (`launch.json` in the state
/// folder): profile, executable inside the game folder, output folder. Used only if it
/// names this instance.
#[derive(Debug, Default)]
pub struct LaunchRequest {
    pub profile: Option<String>,
    pub executable: Option<PathBuf>,
    pub upper: Option<PathBuf>,
}

pub fn launch_request(instance: &Path) -> Option<LaunchRequest> {
    let text = fs::read(super::state_dir().join("launch.json")).ok()?;
    let v: serde_json::Value = serde_json::from_slice(&text).ok()?;
    let same = |a: &Path, b: &Path| {
        fs::canonicalize(a)
            .ok()
            .is_some_and(|a| fs::canonicalize(b).ok() == Some(a))
    };
    let named = PathBuf::from(v.get("instance")?.as_str()?);
    if !same(&named, instance) {
        return None;
    }
    let s = |k: &str| {
        v.get(k)
            .and_then(|x| x.as_str())
            .filter(|x| !x.is_empty())
            .map(str::to_string)
    };
    Some(LaunchRequest {
        profile: s("profile"),
        executable: s("executable").map(PathBuf::from),
        upper: s("upper").map(PathBuf::from),
    })
}

/// Replaces the Skyrim launcher with the requested executable, else with
/// `skse64_loader.exe` when SKSE is installed. Mods can provide both: the overlay with
/// their files is mounted later, so the paths need not exist yet.
fn redirect_launcher(command: &mut [String], prepared: &Prepared, requested: Option<&Path>) {
    let Some(first) = command.first_mut() else {
        return;
    };
    let file = Path::new(first.as_str())
        .file_name()
        .map(|f| f.to_string_lossy().into_owned())
        .unwrap_or_default();
    if !LAUNCHER_NAMES.iter().any(|n| n.eq_ignore_ascii_case(&file)) {
        return;
    }
    let game = GameFolder::of_profile(&prepared.instance, &prepared.profile);
    if let Some(exe) = requested.filter(|e| game.file(e).is_some()) {
        log(&format!("redirect {first} → {} (requested)", exe.display()));
        *first = exe.to_string_lossy().into_owned();
        return;
    }
    let loader = prepared.instance.game_path.join("skse64_loader.exe");
    if game.file(&loader).is_some() {
        log(&format!("redirect {first} → {}", loader.display()));
        *first = loader.to_string_lossy().into_owned();
    } else {
        log("skse64_loader.exe not found, starting the original launcher");
    }
}

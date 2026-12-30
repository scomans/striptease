use std::fs;
use std::io::Write as _;
use std::os::unix::process::CommandExt as _;
use std::path::PathBuf;
use std::process::{Command, ExitCode, Stdio};
use std::time::Instant;

use anyhow::{Context, Result, bail};
use striptease_core::Instance;
use striptease_deploy::overlay::{Layer, OverlaySpec, enter_namespace_and_mount};
use striptease_deploy::{staging, userns, whiteout};
use striptease_index::{OpenOptions, open_profile};

#[path = "runner.rs"]
mod runner;
#[path = "steam.rs"]
mod steam;

use runner::Start;

pub fn main() -> ExitCode {
    match run_main() {
        Ok(code) => code,
        Err(e) => {
            log(&format!("error: {e:#}"));
            eprintln!("striptease-launch: {e:#}");
            ExitCode::FAILURE
        }
    }
}

fn run_main() -> Result<ExitCode> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let (cmd, rest) = args.split_first().context("missing command")?;
    match cmd.as_str() {
        "stage" => {
            let opts = Opts::parse(rest)?;
            let prepared = prepare(&opts)?;
            println!("staging: {}", prepared.staging.display());
            Ok(ExitCode::SUCCESS)
        }
        "run" => {
            let opts = Opts::parse(rest)?;
            if opts.program.is_empty() {
                bail!("missing program after --");
            }
            let prepared = prepare(&opts)?;
            if let Some(list) = &opts.affinity {
                set_affinity(list)?;
            }
            exec_mounted(
                &overlay_spec(&prepared, opts.upper.clone()),
                &opts.program,
                &[],
                opts.cwd.as_deref(),
            )
        }
        // Runs a Windows program of the instance (tool or game) through the game's
        // runner (Proton, umu-run, Wine) inside the overlay.
        "tool" => tool(rest),
        // Runs a Windows program in the game's Wine prefix without the overlay (installers
        // such as Microsoft's .NET runtimes) and waits for it.
        "prefix-run" => prefix_run(rest),
        // Internal: runs in a fresh single-threaded process (unshare(CLONE_NEWUSER)
        // fails in multi-threaded processes, and staging uses a thread pool).
        "__ns-exec" => ns_exec(rest),
        "steam" => steam::compat_tool_entry(rest),
        "install-compat-tool" => steam::install(rest),
        "uninstall-compat-tool" => steam::uninstall(),
        "doctor" => doctor(),
        "apparmor-profile" => {
            print!("{}", userns::apparmor_profile(&launcher_binaries()));
            Ok(ExitCode::SUCCESS)
        }
        "whiteouts" => {
            let opts = Opts::parse(rest)?;
            let instance = Instance::open(&opts.instance)?;
            let upper = opts.upper.unwrap_or(instance.overwrite_dir);
            for w in whiteout::find_whiteouts(&upper) {
                println!("{:?}\t{}", w.kind, w.path);
            }
            Ok(ExitCode::SUCCESS)
        }
        // Internal: namespace probe for `doctor` (single-threaded, like __ns-exec).
        "__probe" => probe(),
        other => bail!("unknown command: {other}"),
    }
}

#[derive(Default)]
pub struct Opts {
    pub instance: PathBuf,
    pub profile: Option<String>,
    pub upper: Option<PathBuf>,
    pub full: bool,
    pub cwd: Option<PathBuf>,
    pub steam_app_id: Option<u32>,
    /// CPU list (`taskset -c` format) the program is bound to.
    pub affinity: Option<String>,
    /// `prefix-run`: a console program: its output is wanted, and it ends when stdin closes.
    pub console: bool,
    pub program: Vec<String>,
}

impl Opts {
    fn parse(args: &[String]) -> Result<Self> {
        let mut o = Opts::default();
        let mut it = args.iter();
        while let Some(a) = it.next() {
            match a.as_str() {
                "--profile" => {
                    o.profile = Some(it.next().context("--profile needs a value")?.clone())
                }
                "--upper" => o.upper = Some(it.next().context("--upper needs a value")?.into()),
                "--full" => o.full = true,
                "--console" => o.console = true,
                "--cwd" => o.cwd = Some(it.next().context("--cwd needs a value")?.into()),
                "--steam-app-id" => {
                    o.steam_app_id = Some(
                        it.next()
                            .context("--steam-app-id needs a value")?
                            .parse()
                            .context("--steam-app-id must be a number")?,
                    )
                }
                "--affinity" => {
                    o.affinity = Some(it.next().context("--affinity needs a value")?.clone())
                }
                "--" => {
                    o.program = it.by_ref().cloned().collect();
                }
                _ if o.instance.as_os_str().is_empty() => o.instance = a.into(),
                other => bail!("unexpected argument: {other}"),
            }
        }
        if o.instance.as_os_str().is_empty() {
            bail!("missing instance directory");
        }
        Ok(o)
    }
}

pub struct Prepared {
    pub instance: Instance,
    pub tree: striptease_tree::FileTree,
    pub profile: String,
    pub staging: PathBuf,
    pub work_root: PathBuf,
    pub data_dir: PathBuf,
    pub install: Option<striptease_game::GameInstall>,
    /// Profile files bind-mounted over the game's copies in the prefix.
    pub binds: Vec<(PathBuf, PathBuf)>,
    /// Root Builder: staging folder of the mods' `Root/` files (`None` = no mod has one).
    pub root_staging: Option<PathBuf>,
}

/// Profile files the game must see instead of its own (MO2 virtualizes the same):
/// `plugins.txt`/`loadorder.txt` always, the INIs with `LocalSettings`, the save folder
/// with `LocalSaves`.
pub fn profile_binds(
    instance: &Instance,
    profile: &str,
    install: &striptease_game::GameInstall,
) -> Vec<(PathBuf, PathBuf)> {
    let env = striptease_game::Env::from_system();
    let dir = instance.profile_dir(profile);
    let mut binds = Vec::new();
    // Without a Wine prefix the paths would point into the Linux home folder.
    if install.prefix().is_none() {
        return binds;
    }
    if let Some(local) = install.app_data_dir(&env) {
        for f in ["plugins.txt", "loadorder.txt"] {
            if dir.join(f).is_file() {
                binds.push((
                    dir.join(f),
                    striptease_core::fsutil::join_case_insensitive(&local, f),
                ));
            }
        }
    }
    let settings = instance.profile_settings(profile);
    if let Some(my_games) = install.my_games_dir(&env) {
        if settings.local_settings {
            for f in install.variant.ini_files() {
                let src = striptease_core::fsutil::join_case_insensitive(&dir, f);
                if src.is_file() {
                    binds.push((
                        src,
                        striptease_core::fsutil::join_case_insensitive(&my_games, f),
                    ));
                }
            }
        }
        if settings.local_saves {
            let saves = dir.join("saves");
            let _ = fs::create_dir_all(&saves);
            binds.push((
                saves,
                striptease_core::fsutil::join_case_insensitive(&my_games, "Saves"),
            ));
        }
    }
    binds
}

/// Opens the profile through the index cache and brings the hardlink staging folder up
/// to date (incrementally, unless `--full`).
pub fn prepare(opts: &Opts) -> Result<Prepared> {
    let t0 = Instant::now();
    let p = open_profile(
        &opts.instance,
        opts.profile.as_deref(),
        OpenOptions::default(),
    )?;
    let open_time = t0.elapsed();
    let work_root = p.instance.base_dir.join(".striptease");
    let staging = work_root.join("staging").join(&p.profile);
    let data_dir = p.instance.game_path.join("Data");
    let origin_dirs: Vec<PathBuf> = p.tree.origins().ids().map(|o| p.origin_dir(o)).collect();
    let origin_names: Vec<&str> = p
        .tree
        .origins()
        .ids()
        .map(|o| p.tree.origins().name(o))
        .collect();
    // The overwrite folder is the overlay's upper layer, so it is not staged.
    // Root Builder: files under a mod's `Root/` folder belong next to the game's
    // executable, not into `Data`. They get their own staging folder and overlay.
    let root_node = p
        .tree
        .node(striptease_tree::ROOT)
        .lookup(ROOT_FOLDER)
        .filter(|&n| p.tree.node(n).is_dir() && has_staged_files(&p.tree, n, p.overwrite_origin));
    let stats = staging::sync_staging(&staging::StageInput {
        tree: &p.tree,
        origin_dirs: &origin_dirs,
        origin_names: &origin_names,
        fingerprints: &p.fingerprints,
        skip_origin: Some(p.overwrite_origin),
        data_dir: &data_dir,
        staging_dir: &staging,
        start: striptease_tree::ROOT,
        exclude: root_node,
        force_full: opts.full,
    })?;
    let root_staging = match root_node {
        Some(node) => {
            let dir = work_root.join("staging-root").join(&p.profile);
            let r = staging::sync_staging(&staging::StageInput {
                tree: &p.tree,
                origin_dirs: &origin_dirs,
                origin_names: &origin_names,
                fingerprints: &p.fingerprints,
                skip_origin: Some(p.overwrite_origin),
                data_dir: &p.instance.game_path,
                staging_dir: &dir,
                start: node,
                exclude: None,
                force_full: opts.full,
            })?;
            log(&format!(
                "root builder: {} files for the game folder",
                r.files
            ));
            Some(dir)
        }
        None => {
            // A stale root staging folder would only waste space.
            let _ = fs::remove_dir_all(work_root.join("staging-root").join(&p.profile));
            None
        }
    };
    log(&format!(
        "staged profile '{}': {} files ({} kept, {} linked, {} copied, {} removed{}) in {:?} (open {:?}, {} of {} folders rescanned)",
        p.profile,
        stats.files,
        stats.kept,
        stats.hardlinked,
        stats.copied,
        stats.removed,
        if stats.full_rebuild {
            ", full rebuild"
        } else {
            ""
        },
        stats.elapsed,
        open_time,
        p.stats.scanned_origins,
        p.stats.scanned_origins + p.stats.cached_origins,
    ));
    let install =
        striptease_game::install_for(&p.instance.game_path, &striptease_game::Env::from_system());
    let binds = install
        .as_ref()
        .map(|i| profile_binds(&p.instance, &p.profile, i))
        .unwrap_or_default();
    Ok(Prepared {
        instance: p.instance,
        tree: p.tree,
        profile: p.profile,
        staging,
        work_root,
        data_dir,
        install,
        binds,
        root_staging,
    })
}

/// Top-level folder whose contents Root Builder deploys into the game folder.
pub const ROOT_FOLDER: &str = "root";

/// Does the folder hold a file of a mod (not only of the overwrite folder)?
fn has_staged_files(tree: &striptease_tree::FileTree, dir: u32, skip: u32) -> bool {
    let mut stack = vec![dir];
    while let Some(d) = stack.pop() {
        for &c in tree.node(d).children() {
            if tree.node(c).is_dir() {
                stack.push(c);
            } else if tree.node(c).winner().is_some_and(|w| w != skip) {
                return true;
            }
        }
    }
    false
}

fn dir_has_entries(dir: &std::path::Path) -> bool {
    fs::read_dir(dir).is_ok_and(|mut rd| rd.next().is_some())
}

pub fn overlay_spec(p: &Prepared, upper: Option<PathBuf>) -> OverlaySpec {
    // With an own upper folder (output mod, tool run) the overwrite folder's files
    // still belong to the setup: it becomes the topmost lower layer.
    let mut lower = vec![p.staging.clone(), p.data_dir.clone()];
    if upper.as_ref().is_some_and(|u| {
        u != &p.instance.overwrite_dir && dir_has_entries(&p.instance.overwrite_dir)
    }) {
        lower.insert(0, p.instance.overwrite_dir.clone());
    }
    // overlayfs needs workdir and upperdir on the same filesystem.
    let (upper, work) = match upper {
        Some(u) => {
            let name = u
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default();
            let work = u.parent().unwrap_or(&u).join(format!(".{name}.ovlwork"));
            (u, work)
        }
        None => (p.instance.overwrite_dir.clone(), p.work_root.join("work")),
    };
    OverlaySpec {
        lower,
        work,
        upper,
        target: p.data_dir.clone(),
        binds: p.binds.clone(),
        root: p.root_staging.as_ref().map(|staging| Layer {
            lower: vec![staging.clone(), p.instance.game_path.clone()],
            // Files the game or a tool writes next to the executable.
            upper: p.work_root.join("root-overwrite"),
            work: p.work_root.join("root-work"),
            target: p.instance.game_path.clone(),
        }),
    }
}

/// `tool <instance> [--profile P] [--upper DIR] [--cwd DIR] [--steam-app-id N] -- <exe> [args…]`
fn prefix_run(args: &[String]) -> Result<ExitCode> {
    let opts = Opts::parse(args)?;
    let (exe, exe_args) = opts
        .program
        .split_first()
        .context("missing program after --")?;
    let instance = Instance::open(&opts.instance)?;
    let install =
        striptease_game::install_for(&instance.game_path, &striptease_game::Env::from_system())
            .context("the game install of this instance was not found")?;
    let start = if opts.console {
        Start::Console
    } else {
        Start::Program
    };
    let plan = runner::plan(
        start,
        &install,
        std::path::Path::new(exe),
        exe_args,
        opts.steam_app_id,
    )?;
    log(&format!(
        "prefix-run: {:?} env {:?}",
        plan.program, plan.env
    ));
    let (program, rest) = plan.program.split_first().context("empty run plan")?;
    let mut command = Command::new(program);
    command
        .args(rest)
        .envs(plan.env.iter().map(|(k, v)| (k, v)));
    let status = match start {
        Start::Program => command.status(),
        Start::Console => run_while_stdin_open(command),
    }
    .with_context(|| format!("starting {program}"))?;
    Ok(ExitCode::from(
        status.code().unwrap_or(1).clamp(0, 255) as u8
    ))
}

/// Runs a program nobody sees: it ends when our stdin closes, because the app stops it or
/// is gone itself. Proton starts several processes, so all of them (one group) are ended.
fn run_while_stdin_open(mut command: Command) -> std::io::Result<std::process::ExitStatus> {
    let mut child = command.stdin(Stdio::null()).process_group(0).spawn()?;
    let group = child.id() as libc::pid_t;
    std::thread::spawn(move || {
        let _ = std::io::copy(&mut std::io::stdin(), &mut std::io::sink());
        // SAFETY: plain syscall; the group is our child's.
        unsafe { libc::kill(-group, libc::SIGTERM) };
    });
    child.wait()
}

fn tool(args: &[String]) -> Result<ExitCode> {
    let opts = Opts::parse(args)?;
    let (exe, exe_args) = opts
        .program
        .split_first()
        .context("missing program after --")?;
    let prepared = prepare(&opts)?;
    let install = prepared
        .install
        .as_ref()
        .context("the game install of this instance was not found")?;
    let in_overlay =
        |p: &std::path::Path| striptease_index::virtual_path(&prepared.instance, &prepared.tree, p);
    let exe = in_overlay(std::path::Path::new(exe));
    let plan = runner::plan(Start::Program, install, &exe, exe_args, opts.steam_app_id)?;
    log(&format!(
        "tool (profile '{}'): {:?} env {:?}",
        prepared.profile, plan.program, plan.env
    ));
    let cwd = opts
        .cwd
        .as_deref()
        .map(in_overlay)
        .or_else(|| exe.parent().map(PathBuf::from));
    if let Some(list) = &opts.affinity {
        set_affinity(list)?;
    }
    exec_mounted(
        &overlay_spec(&prepared, opts.upper.clone()),
        &plan.program,
        &plan.env,
        cwd.as_deref(),
    )
}

/// Binds this process (and everything it starts, the game included) to the CPUs in
/// `list`. The affinity survives `exec` and is inherited by child processes.
fn set_affinity(list: &str) -> Result<()> {
    let cpus = striptease_core::process::cpu::parse_cpu_list(list).map_err(anyhow::Error::msg)?;
    if cpus.is_empty() {
        bail!("empty CPU list");
    }
    // SAFETY: cpu_set_t is plain data; CPU_SET checks nothing, so indices stay below
    // CPU_SETSIZE (parse_cpu_list caps them at 1023).
    unsafe {
        let mut set: libc::cpu_set_t = std::mem::zeroed();
        for &c in &cpus {
            libc::CPU_SET(c, &mut set);
        }
        if libc::sched_setaffinity(0, std::mem::size_of::<libc::cpu_set_t>(), &set) != 0 {
            bail!(
                "setting the CPU affinity to {list}: {}",
                std::io::Error::last_os_error()
            );
        }
    }
    log(&format!("CPU affinity: {list}"));
    Ok(())
}

/// Re-executes this binary as `__ns-exec`, which mounts the overlay in a private
/// namespace and then replaces itself with `program`. Does not return on success.
pub fn exec_mounted(
    spec: &OverlaySpec,
    program: &[String],
    env: &[(String, String)],
    cwd: Option<&std::path::Path>,
) -> Result<ExitCode> {
    let mut cmd = Command::new(std::env::current_exe()?);
    cmd.envs(env.iter().map(|(k, v)| (k, v)));
    cmd.arg("__ns-exec");
    if let Some(c) = cwd {
        cmd.arg("--cwd").arg(c);
    }
    for (src, dst) in &spec.binds {
        cmd.arg("--bind").arg(src).arg("--to").arg(dst);
    }
    if let Some(r) = &spec.root {
        for l in &r.lower {
            cmd.arg("--root-lower").arg(l);
        }
        cmd.arg("--root-upper")
            .arg(&r.upper)
            .arg("--root-work")
            .arg(&r.work)
            .arg("--root-target")
            .arg(&r.target);
    }
    for l in &spec.lower {
        cmd.arg("--lower").arg(l);
    }
    cmd.arg("--upper")
        .arg(&spec.upper)
        .arg("--work")
        .arg(&spec.work)
        .arg("--target")
        .arg(&spec.target);
    cmd.arg("--").args(program);
    let err = cmd.exec();
    bail!("re-exec for namespace: {err}")
}

fn ns_exec(args: &[String]) -> Result<ExitCode> {
    let mut spec = OverlaySpec {
        lower: vec![],
        upper: PathBuf::new(),
        work: PathBuf::new(),
        target: PathBuf::new(),
        binds: vec![],
        root: None,
    };
    let mut root = Layer {
        lower: vec![],
        upper: PathBuf::new(),
        work: PathBuf::new(),
        target: PathBuf::new(),
    };
    let mut it = args.iter();
    let mut program = Vec::new();
    let mut cwd: Option<PathBuf> = None;
    while let Some(a) = it.next() {
        let mut val = || it.next().map(PathBuf::from).context("missing value");
        match a.as_str() {
            "--cwd" => cwd = Some(val()?),
            "--bind" => {
                let src = val()?;
                let to = it.next().context("--bind needs --to")?;
                if to != "--to" {
                    bail!("--bind needs --to");
                }
                let dst = it.next().map(PathBuf::from).context("missing value")?;
                spec.binds.push((src, dst));
            }
            "--lower" => spec.lower.push(val()?),
            "--root-lower" => root.lower.push(val()?),
            "--root-upper" => root.upper = val()?,
            "--root-work" => root.work = val()?,
            "--root-target" => root.target = val()?,
            "--upper" => spec.upper = val()?,
            "--work" => spec.work = val()?,
            "--target" => spec.target = val()?,
            "--" => {
                program = it.by_ref().cloned().collect();
                break;
            }
            other => bail!("unexpected argument: {other}"),
        }
    }
    let (prog, prog_args) = program.split_first().context("missing program")?;
    if !root.lower.is_empty() {
        spec.root = Some(root);
    }
    if let Err(e) = enter_namespace_and_mount(&spec) {
        let status = userns::check();
        let hint = status
            .problem
            .map(|p| format!("\n{p}\nRun `striptease-launch apparmor-profile` for the profile."))
            .unwrap_or_default();
        bail!("mounting overlay on {}: {e}{hint}", spec.target.display());
    }
    log(&format!(
        "overlay mounted on {} (upper {})",
        spec.target.display(),
        spec.upper.display()
    ));
    // The mount point is our cwd's ancestor in many cases; re-enter cwd so relative paths see the overlay.
    match cwd {
        Some(c) => std::env::set_current_dir(&c)
            .with_context(|| format!("working directory {}", c.display()))?,
        None => {
            if let Ok(c) = std::env::current_dir() {
                let _ = std::env::set_current_dir(c);
            }
        }
    }
    let err = Command::new(prog).args(prog_args).exec();
    bail!("exec {prog}: {err}")
}

/// Paths the AppArmor profile must cover: this binary and the copy used by the Steam
/// compatibility tool.
fn launcher_binaries() -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        out.push(exe);
    }
    let installed = steam::installed_launcher_path();
    if !out.contains(&installed) {
        out.push(installed);
    }
    out
}

/// Prints whether overlay deployment can work on this system.
fn doctor() -> Result<ExitCode> {
    let status = userns::check();
    println!(
        "kernel allows unprivileged user namespaces: {}",
        status.kernel_allows
    );
    println!(
        "AppArmor restricts user namespaces:        {}",
        status.apparmor_restricted
    );
    println!(
        "AppArmor profile installed:                {}",
        status.profile_installed
    );
    let probe = Command::new(std::env::current_exe()?)
        .arg("__probe")
        .output()?;
    let ok = probe.status.success();
    println!(
        "namespace + mount probe:                    {}",
        if ok {
            "ok".to_string()
        } else {
            String::from_utf8_lossy(&probe.stderr).trim().to_string()
        }
    );
    if let Some(p) = &status.problem {
        println!("\nproblem: {p}");
        if status.apparmor_restricted {
            let file = std::env::temp_dir().join(userns::PROFILE_NAME);
            fs::write(&file, userns::apparmor_profile(&launcher_binaries()))?;
            println!(
                "\nprofile written to {}; install it with:\n{}",
                file.display(),
                userns::install_commands(&file)
            );
        }
    }
    Ok(if ok {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    })
}

/// Creates a user + mount namespace and mounts a tmpfs inside it.
fn probe() -> Result<ExitCode> {
    let dir = std::env::temp_dir().join(format!("striptease-probe-{}", std::process::id()));
    fs::create_dir_all(&dir)?;
    // SAFETY: plain libc calls in a fresh single-threaded process.
    let r = unsafe {
        if libc::unshare(libc::CLONE_NEWUSER | libc::CLONE_NEWNS) != 0 {
            Err(format!("unshare: {}", std::io::Error::last_os_error()))
        } else {
            let target = std::ffi::CString::new(dir.as_os_str().as_encoded_bytes())?;
            let fstype = std::ffi::CString::new("tmpfs")?;
            if libc::mount(
                fstype.as_ptr(),
                target.as_ptr(),
                fstype.as_ptr(),
                0,
                std::ptr::null(),
            ) != 0
            {
                Err(format!("mount: {}", std::io::Error::last_os_error()))
            } else {
                Ok(())
            }
        }
    };
    let _ = fs::remove_dir(&dir);
    match r {
        Ok(()) => Ok(ExitCode::SUCCESS),
        Err(e) => bail!(e),
    }
}

pub fn state_dir() -> PathBuf {
    std::env::var_os("XDG_STATE_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| home().join(".local/state"))
        .join("striptease")
}

pub fn home() -> PathBuf {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/"))
}

/// Appends to `~/.local/state/striptease/launch.log` (Steam swallows stdout/stderr).
pub fn log(msg: &str) {
    let dir = state_dir();
    let _ = fs::create_dir_all(&dir);
    if let Ok(mut f) = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("launch.log"))
    {
        let _ = writeln!(f, "[{}] {msg}", std::process::id());
    }
    eprintln!("{msg}");
}

//! Write protection (PLAN 4.4).
//!
//! - **MO2 open:** before every write the app checks whether MO2 has the same instance
//!   open (process list: `ModOrganizer.exe` from the instance folder; under Linux also
//!   inside Wine/Proton, where the command line holds the Windows path). If so, the
//!   instance is read-only.
//! - **Two app windows:** `.striptease/lock` holds the process id of the app process
//!   that edits the instance. Another process only gets read access while that process
//!   lives.
//! - **A tool writes its output mod:** some tools read the whole instance and write into a
//!   mod while they run (lodlite). An edit in between would mix old and new files in the
//!   output, so the app does not edit the instance until they are done.
//!
//! [`read_only`] answers whether the first or the last holds right now.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use crate::instance::Instance;
use crate::process::{ProcInfo, named, processes};

const MO2_EXE: &str = "ModOrganizer.exe";

/// Why an instance is read-only.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReadOnly {
    /// MO2 has the instance open (process id, executable path as seen).
    Mo2Running { pid: u32, exe: String },
    /// Another S.T.R.I.P.T.E.A.S.E. process edits it.
    OtherApp { pid: u32 },
    /// A tool started by this app reads the instance and writes into a mod.
    ToolWriting { tool: String },
}

impl std::fmt::Display for ReadOnly {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ReadOnly::Mo2Running { pid, .. } => write!(
                f,
                "Mod Organizer 2 has this instance open (process {pid}); close it to make changes"
            ),
            ReadOnly::OtherApp { pid } => write!(
                f,
                "another S.T.R.I.P.T.E.A.S.E. window edits this instance (process {pid})"
            ),
            ReadOnly::ToolWriting { tool } => write!(
                f,
                "{tool} is working on this instance; wait until it is done."
            ),
        }
    }
}

fn norm(p: &Path) -> String {
    let p = fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    let s = p.to_string_lossy().replace('\\', "/");
    let s = s.trim_end_matches('/').to_string();
    if cfg!(windows) { s.to_lowercase() } else { s }
}

/// Is `p` a running MO2 that belongs to `instance`? Matches `ModOrganizer.exe` in the
/// instance folder (portable instance) or an argument naming the instance folder.
pub fn mo2_matches(p: &ProcInfo, instance_dirs: &[String]) -> Option<String> {
    let exe = p.paths.iter().find(|a| named(a, MO2_EXE))?;
    let native = crate::paths::from_mo2(exe);
    let mut candidates: Vec<String> = Vec::new();
    if let Some(dir) = native.parent().filter(|d| !d.as_os_str().is_empty()) {
        candidates.push(norm(dir));
    } else if let Some(cwd) = &p.cwd {
        candidates.push(norm(cwd));
    }
    // `ModOrganizer.exe -i <instance dir>` or a path argument.
    for a in &p.paths {
        if a.contains('/') || a.contains('\\') {
            candidates.push(norm(&crate::paths::from_mo2(a)));
        }
    }
    candidates
        .iter()
        .any(|c| instance_dirs.contains(c))
        .then(|| exe.clone())
}

fn pid_alive(pid: u32) -> bool {
    #[cfg(target_os = "linux")]
    {
        Path::new(&format!("/proc/{pid}")).exists()
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::Threading::{
            GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
        };
        // SAFETY: the handle is checked and closed.
        unsafe {
            let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if h.is_null() {
                return false;
            }
            let mut code = 0u32;
            let ok = GetExitCodeProcess(h, &mut code) != 0;
            CloseHandle(h);
            ok && code == 259 // STILL_ACTIVE
        }
    }
    #[cfg(not(any(target_os = "linux", windows)))]
    {
        let _ = pid;
        true
    }
}

/// Folders that identify an instance for the MO2 check: the instance folder and, if
/// different, its base directory.
fn instance_dirs(instance: &Instance) -> Vec<String> {
    let mut v = vec![norm(&instance.root)];
    let base = norm(&instance.base_dir);
    if !v.contains(&base) {
        v.push(base);
    }
    v
}

type Mo2Cache = HashMap<PathBuf, (Instant, Option<ReadOnly>)>;

static MO2_CACHE: LazyLock<Mutex<Mo2Cache>> = LazyLock::new(|| Mutex::new(HashMap::new()));

/// Checks whether MO2 has the instance open. Results are cached for a second, so a burst
/// of edits scans the process list once.
fn mo2_running(instance: &Instance) -> Option<ReadOnly> {
    let key = instance.root.clone();
    if let Ok(cache) = MO2_CACHE.lock()
        && let Some((at, r)) = cache.get(&key)
        && at.elapsed() < Duration::from_secs(1)
    {
        return r.clone();
    }
    let dirs = instance_dirs(instance);
    let r = processes(MO2_EXE)
        .iter()
        .find_map(|p| mo2_matches(p, &dirs).map(|exe| ReadOnly::Mo2Running { pid: p.pid, exe }));
    if let Ok(mut cache) = MO2_CACHE.lock() {
        cache.insert(key, (Instant::now(), r.clone()));
    }
    r
}

/// Tools writing into an instance (data folder → tool name).
static WRITERS: LazyLock<Mutex<HashMap<PathBuf, String>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn writers() -> std::sync::MutexGuard<'static, HashMap<PathBuf, String>> {
    WRITERS.lock().unwrap_or_else(|e| e.into_inner())
}

/// Says which tool writes into the instance from now on; `None` when it is done.
pub fn set_tool_writing(instance: &Instance, tool: Option<&str>) {
    match tool {
        Some(tool) => writers().insert(instance.data_dir(), tool.to_string()),
        None => writers().remove(&instance.data_dir()),
    };
}

/// The tool that writes into the instance right now.
pub fn tool_writing(instance: &Instance) -> Option<ReadOnly> {
    let tool = writers().get(&instance.data_dir()).cloned()?;
    Some(ReadOnly::ToolWriting { tool })
}

/// Why nobody may edit the instance right now (another app process is found by
/// [`InstanceLock::acquire`]).
pub fn read_only(instance: &Instance) -> Option<ReadOnly> {
    tool_writing(instance).or_else(|| mo2_running(instance))
}

/// Holders of `.striptease/lock` in this process (path → count).
static HELD: LazyLock<Mutex<HashMap<PathBuf, usize>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// The app's edit lock on an instance (`.striptease/lock`). Shared by all sessions of
/// this process; the file is removed when the last one is dropped.
#[derive(Debug)]
pub struct InstanceLock {
    path: PathBuf,
}

impl InstanceLock {
    /// Takes the lock, or reports the other process that holds it.
    pub fn acquire(data_dir: &Path) -> Result<Self, ReadOnly> {
        let path = data_dir.join("lock");
        let me = std::process::id();
        let mut held = HELD.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(n) = held.get_mut(&path) {
            *n += 1;
            return Ok(Self { path });
        }
        if let Some(pid) = fs::read_to_string(&path)
            .ok()
            .and_then(|t| t.lines().next()?.trim().parse::<u32>().ok())
            && pid != me
            && pid_alive(pid)
        {
            return Err(ReadOnly::OtherApp { pid });
        }
        let _ = fs::create_dir_all(data_dir);
        let _ = fs::write(&path, format!("{me}\n"));
        held.insert(path.clone(), 1);
        Ok(Self { path })
    }
}

impl Drop for InstanceLock {
    fn drop(&mut self) {
        let mut held = HELD.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(n) = held.get_mut(&self.path) {
            *n -= 1;
            if *n == 0 {
                held.remove(&self.path);
                let _ = fs::remove_file(&self.path);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_writing_tool_closes_the_instance_until_it_is_done() {
        let dir = std::env::temp_dir().join(format!("striptease-writer-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("ModOrganizer.ini"), "[General]\ngamePath=/game\n").unwrap();
        let inst = Instance::open(&dir).unwrap();
        assert!(tool_writing(&inst).is_none());
        set_tool_writing(&inst, Some("lodlite"));
        let why = read_only(&inst).unwrap().to_string();
        assert!(why.starts_with("lodlite is working"), "{why}");
        set_tool_writing(&inst, None);
        assert!(tool_writing(&inst).is_none());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn matches_mo2_under_wine() {
        let dir = std::env::temp_dir().join(format!("striptease-lock-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let dirs = vec![norm(&dir)];
        let wine_path = crate::paths::to_mo2(&dir.join("ModOrganizer.exe"));
        let p = ProcInfo {
            pid: 7,
            paths: vec![wine_path],
            cwd: None,
        };
        if cfg!(not(windows)) {
            assert!(mo2_matches(&p, &dirs).is_some());
        }
        let other = ProcInfo {
            pid: 8,
            paths: vec![r"C:\Tools\ModOrganizer.exe".into()],
            cwd: None,
        };
        assert!(mo2_matches(&other, &dirs).is_none());
        let not_mo2 = ProcInfo {
            pid: 9,
            paths: vec!["/usr/bin/bash".into()],
            cwd: Some(dir.clone()),
        };
        assert!(mo2_matches(&not_mo2, &dirs).is_none());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn lock_is_shared_in_process_and_blocks_others() {
        let dir = std::env::temp_dir().join(format!("striptease-lockf-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let a = InstanceLock::acquire(&dir).unwrap();
        let b = InstanceLock::acquire(&dir).unwrap();
        drop(a);
        assert!(dir.join("lock").exists());
        drop(b);
        assert!(!dir.join("lock").exists());
        // A live foreign process (pid 1) holds it.
        if cfg!(target_os = "linux") {
            fs::create_dir_all(&dir).unwrap();
            fs::write(dir.join("lock"), "1\n").unwrap();
            assert_eq!(
                InstanceLock::acquire(&dir).unwrap_err(),
                ReadOnly::OtherApp { pid: 1 }
            );
            // A stale lock of a dead process is taken over.
            fs::write(dir.join("lock"), "4000000000\n").unwrap();
            assert!(InstanceLock::acquire(&dir).is_ok());
        }
        let _ = fs::remove_dir_all(dir);
    }
}

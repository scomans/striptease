//! Programs on this machine: which ones run, by file name, and the CPUs they get ([`cpu`]).
//! Under Linux also inside Wine/Proton, where the command
//! line holds the Windows path.

#[cfg(target_os = "linux")]
use std::fs;
use std::path::PathBuf;

pub mod cpu;

/// A running process as far as the checks need it.
#[derive(Debug, Clone)]
pub struct ProcInfo {
    pub pid: u32,
    /// Executable path(s) and arguments as the process sees them.
    pub paths: Vec<String>,
    /// Working directory (Linux), which Wine sets to the program folder.
    pub cwd: Option<PathBuf>,
}

/// Is `path` (Windows or Unix form) the program `name`?
pub(crate) fn named(path: &str, name: &str) -> bool {
    path.rsplit(['/', '\\'])
        .next()
        .is_some_and(|file| file.eq_ignore_ascii_case(name))
}

/// Does the program `name` run? Only the program itself counts, not a process that was
/// given its path as an argument (Proton, a launcher).
pub fn is_running(name: &str) -> bool {
    processes(name)
        .iter()
        .any(|p| p.paths.first().is_some_and(|exe| named(exe, name)))
}

/// Processes whose command line names the program `name` (on Windows: whose program it is).
#[cfg(target_os = "linux")]
pub(crate) fn processes(name: &str) -> Vec<ProcInfo> {
    let needle = name.to_lowercase();
    let Ok(rd) = fs::read_dir("/proc") else {
        return Vec::new();
    };
    rd.flatten()
        .filter_map(|e| {
            let pid: u32 = e.file_name().to_str()?.parse().ok()?;
            let raw = fs::read(e.path().join("cmdline")).ok()?;
            // Cheap filter before splitting: almost no process matters.
            let lower = String::from_utf8_lossy(&raw).to_lowercase();
            if !lower.contains(&needle) {
                return None;
            }
            let paths = raw
                .split(|&b| b == 0)
                .filter(|s| !s.is_empty())
                .map(|s| String::from_utf8_lossy(s).into_owned())
                .collect();
            Some(ProcInfo {
                pid,
                paths,
                cwd: fs::read_link(e.path().join("cwd")).ok(),
            })
        })
        .collect()
}

#[cfg(windows)]
pub(crate) fn processes(name: &str) -> Vec<ProcInfo> {
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW,
        TH32CS_SNAPPROCESS,
    };
    use windows_sys::Win32::System::Threading::{
        OpenProcess, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
        QueryFullProcessImageNameW,
    };
    let mut out = Vec::new();
    // SAFETY: plain Win32 calls with owned buffers; handles are closed below.
    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snap == INVALID_HANDLE_VALUE {
            return out;
        }
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut ok = Process32FirstW(snap, &mut entry) != 0;
        while ok {
            let len = entry.szExeFile.iter().position(|&c| c == 0).unwrap_or(0);
            let exe = String::from_utf16_lossy(&entry.szExeFile[..len]);
            if exe.eq_ignore_ascii_case(name) {
                let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, entry.th32ProcessID);
                if !h.is_null() {
                    let mut buf = [0u16; 1024];
                    let mut size = buf.len() as u32;
                    if QueryFullProcessImageNameW(
                        h,
                        PROCESS_NAME_WIN32,
                        buf.as_mut_ptr(),
                        &mut size,
                    ) != 0
                    {
                        out.push(ProcInfo {
                            pid: entry.th32ProcessID,
                            paths: vec![String::from_utf16_lossy(&buf[..size as usize])],
                            cwd: None,
                        });
                    }
                    CloseHandle(h);
                }
            }
            ok = Process32NextW(snap, &mut entry) != 0;
        }
        CloseHandle(snap);
    }
    out
}

#[cfg(not(any(target_os = "linux", windows)))]
pub(crate) fn processes(_name: &str) -> Vec<ProcInfo> {
    Vec::new()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compares_file_names() {
        assert!(named(r"Z:\games\Skyrim\SkyrimSE.exe", "SkyrimSE.exe"));
        assert!(named("/games/skyrimse.exe", "SkyrimSE.exe"));
        assert!(!named(r"Z:\games\OldSkyrimSE.exe", "SkyrimSE.exe"));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn finds_the_program_but_not_its_mention() {
        use std::os::unix::process::CommandExt;
        use std::process::Command;
        let name = format!("striptease-test-{}.exe", std::process::id());
        let path = format!(r"Z:\games\{name}");
        let mut mention = Command::new("sh")
            .args(["-c", "read x", &path])
            .stdin(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        assert!(!is_running(&name));
        let mut program = Command::new("sh")
            .arg0(&path)
            .args(["-c", "read x"])
            .stdin(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        assert!(is_running(&name));
        for p in [&mut mention, &mut program] {
            p.kill().unwrap();
            p.wait().unwrap();
        }
        assert!(!is_running(&name));
    }
}

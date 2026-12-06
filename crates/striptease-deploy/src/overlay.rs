//! Linux: overlay mount inside an unprivileged user + mount namespace.
//!
//! After [`enter_namespace_and_mount`] the calling process (and every child it starts)
//! sees the merged `Data` folder; the rest of the system does not. The mount vanishes
//! when the last process in the namespace exits.

use std::ffi::CString;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

pub struct OverlaySpec {
    /// Lower layers, highest priority first (e.g. staging, then the original Data).
    pub lower: Vec<PathBuf>,
    /// Receives new and modified files (MO2's overwrite folder).
    pub upper: PathBuf,
    /// Overlayfs scratch folder; must be on the same filesystem as `upper`.
    pub work: PathBuf,
    /// Mount point, usually the game's `Data` folder.
    pub target: PathBuf,
    /// Files or folders bind-mounted over others after the overlay (source, target):
    /// the profile's `plugins.txt`/`loadorder.txt`, INIs and saves over the game's copies
    /// in the prefix. The game writes straight into the profile; outside the namespace
    /// nothing changes. Missing targets are created empty first.
    pub binds: Vec<(PathBuf, PathBuf)>,
    /// Root Builder: an overlay on the game folder itself, mounted before the `Data`
    /// overlay, with the mods' `Root/` files staged in `root.lower[0]`.
    pub root: Option<Layer>,
}

/// One extra overlay mount (lower layers highest priority first).
#[derive(Debug, Clone)]
pub struct Layer {
    pub lower: Vec<PathBuf>,
    pub upper: PathBuf,
    pub work: PathBuf,
    pub target: PathBuf,
}

fn cstr(p: &Path) -> io::Result<CString> {
    CString::new(p.as_os_str().as_encoded_bytes())
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidInput, e))
}

fn check(ret: libc::c_int, what: &str) -> io::Result<()> {
    if ret == 0 {
        Ok(())
    } else {
        let e = io::Error::last_os_error();
        Err(io::Error::new(e.kind(), format!("{what}: {e}")))
    }
}

/// Escapes characters that are special in overlayfs mount options.
fn escape_opt(p: &Path) -> String {
    p.to_string_lossy()
        .replace('\\', "\\\\")
        .replace(',', "\\,")
        .replace(':', "\\:")
}

/// Unshares user + mount namespaces (keeping the current uid/gid) and mounts the overlay.
pub fn enter_namespace_and_mount(spec: &OverlaySpec) -> io::Result<()> {
    // SAFETY: plain libc calls on the current process; arguments are valid C strings.
    unsafe {
        let uid = libc::geteuid();
        let gid = libc::getegid();
        check(
            libc::unshare(libc::CLONE_NEWUSER | libc::CLONE_NEWNS),
            "unshare",
        )?;
        fs::write("/proc/self/setgroups", "deny")?;
        fs::write("/proc/self/uid_map", format!("{uid} {uid} 1"))?;
        fs::write("/proc/self/gid_map", format!("{gid} {gid} 1"))?;

        let root = CString::new("/").unwrap();
        check(
            libc::mount(
                std::ptr::null(),
                root.as_ptr(),
                std::ptr::null(),
                libc::MS_REC | libc::MS_PRIVATE,
                std::ptr::null(),
            ),
            "make / private",
        )?;

        if let Some(root) = &spec.root {
            mount_overlay(&root.lower, &root.upper, &root.work, &root.target)?;
        }
        mount_overlay(&spec.lower, &spec.upper, &spec.work, &spec.target)?;
        for (src, dst) in &spec.binds {
            if !dst.exists() {
                if let Some(parent) = dst.parent() {
                    fs::create_dir_all(parent)?;
                }
                if src.is_dir() {
                    fs::create_dir_all(dst)?;
                } else {
                    fs::write(dst, b"")?;
                }
            }
            check(
                libc::mount(
                    cstr(src)?.as_ptr(),
                    cstr(dst)?.as_ptr(),
                    std::ptr::null(),
                    libc::MS_BIND | libc::MS_REC,
                    std::ptr::null(),
                ),
                &format!("bind {} → {}", src.display(), dst.display()),
            )?;
        }
    }
    Ok(())
}

/// Mounts one overlay (inside the namespace).
fn mount_overlay(lower: &[PathBuf], upper: &Path, work: &Path, target: &Path) -> io::Result<()> {
    fs::create_dir_all(upper)?;
    fs::create_dir_all(work)?;
    let lower = lower
        .iter()
        .map(|p| escape_opt(p))
        .collect::<Vec<_>>()
        .join(":");
    let opts = format!(
        "lowerdir={lower},upperdir={},workdir={},userxattr",
        escape_opt(upper),
        escape_opt(work)
    );
    let opts = CString::new(opts).map_err(|e| io::Error::new(io::ErrorKind::InvalidInput, e))?;
    let fstype = CString::new("overlay").unwrap();
    // SAFETY: valid C strings; called inside the private mount namespace.
    check(
        unsafe {
            libc::mount(
                fstype.as_ptr(),
                cstr(target)?.as_ptr(),
                fstype.as_ptr(),
                0,
                opts.as_ptr().cast(),
            )
        },
        &format!("mount overlay on {}", target.display()),
    )
}

//! Windows deployment through usvfs, the hooking VFS that MO2 ships (`usvfs_x64.dll`).
//!
//! The DLL is loaded at runtime instead of linked, so building needs no usvfs SDK and
//! the DLL from an existing MO2 installation (or a bundled copy) can be used.
//! Only the small C API that MO2 itself uses is bound here.

#![cfg(windows)]

use std::ffi::{CString, OsStr, c_char, c_int, c_uint, c_void};
use std::os::windows::ffi::OsStrExt as _;
use std::path::Path;

use libloading::{Library, Symbol};

type Bool = c_int;
type Wide = *const u16;

/// Link flags from `usvfs.h`.
pub mod flags {
    pub const FAIL_IF_EXISTS: u32 = 0x01;
    pub const MONITOR_CHANGES: u32 = 0x02;
    /// New files created in the destination go to the source (MO2's overwrite folder).
    pub const CREATE_TARGET: u32 = 0x04;
    pub const RECURSIVE: u32 = 0x08;
    pub const FAIL_IF_SKIPPED: u32 = 0x10;
}

#[repr(C)]
pub struct ProcessInformation {
    pub process: *mut c_void,
    pub thread: *mut c_void,
    pub process_id: u32,
    pub thread_id: u32,
}

#[repr(C)]
struct StartupInfoW {
    cb: u32,
    reserved: Wide,
    desktop: Wide,
    title: Wide,
    x: u32,
    y: u32,
    x_size: u32,
    y_size: u32,
    x_count_chars: u32,
    y_count_chars: u32,
    fill_attribute: u32,
    flags: u32,
    show_window: u16,
    cb_reserved2: u16,
    reserved2: *mut u8,
    std_input: *mut c_void,
    std_output: *mut c_void,
    std_error: *mut c_void,
}

#[derive(Debug, thiserror::Error)]
pub enum UsvfsError {
    #[error("loading usvfs: {0}")]
    Load(#[from] libloading::Error),
    #[error("usvfs call failed: {0}")]
    Call(&'static str),
}

fn wide(s: &OsStr) -> Vec<u16> {
    s.encode_wide().chain(std::iter::once(0)).collect()
}

/// A connected usvfs instance. Disconnects on drop.
pub struct Usvfs {
    lib: Library,
}

impl Usvfs {
    /// Loads `usvfs_x64.dll` and creates a VFS instance named `instance_name`.
    pub fn create(dll: &Path, instance_name: &str) -> Result<Self, UsvfsError> {
        // SAFETY: the signatures match usvfs.h (WINAPI = "system").
        unsafe {
            let lib = Library::new(dll)?;
            let create_params: Symbol<unsafe extern "system" fn() -> *mut c_void> =
                lib.get(b"usvfsCreateParameters\0")?;
            let set_name: Symbol<unsafe extern "system" fn(*mut c_void, *const c_char)> =
                lib.get(b"usvfsSetInstanceName\0")?;
            let create_vfs: Symbol<unsafe extern "system" fn(*const c_void) -> Bool> =
                lib.get(b"usvfsCreateVFS\0")?;
            let free_params: Symbol<unsafe extern "system" fn(*mut c_void)> =
                lib.get(b"usvfsFreeParameters\0")?;

            let params = create_params();
            let name =
                CString::new(instance_name).map_err(|_| UsvfsError::Call("instance name"))?;
            set_name(params, name.as_ptr());
            let ok = create_vfs(params);
            free_params(params);
            if ok == 0 {
                return Err(UsvfsError::Call("usvfsCreateVFS"));
            }
            Ok(Self { lib })
        }
    }

    /// Maps `source` (a mod folder) onto `destination` (e.g. the game's Data folder).
    pub fn link_directory(
        &self,
        source: &Path,
        destination: &Path,
        link_flags: u32,
    ) -> Result<(), UsvfsError> {
        // SAFETY: see `create`; strings are NUL-terminated UTF-16.
        unsafe {
            let f: Symbol<unsafe extern "system" fn(Wide, Wide, c_uint) -> Bool> =
                self.lib.get(b"usvfsVirtualLinkDirectoryStatic\0")?;
            let (s, d) = (wide(source.as_os_str()), wide(destination.as_os_str()));
            if f(s.as_ptr(), d.as_ptr(), link_flags) == 0 {
                return Err(UsvfsError::Call("usvfsVirtualLinkDirectoryStatic"));
            }
        }
        Ok(())
    }

    /// Starts `exe` with the hooks injected; the child (and its children) see the VFS.
    pub fn spawn_hooked(
        &self,
        exe: &Path,
        command_line: &str,
        cwd: &Path,
    ) -> Result<ProcessInformation, UsvfsError> {
        type CreateProcessHooked = unsafe extern "system" fn(
            Wide,
            *mut u16,
            *mut c_void,
            *mut c_void,
            Bool,
            u32,
            *mut c_void,
            Wide,
            *mut StartupInfoW,
            *mut ProcessInformation,
        ) -> Bool;
        // SAFETY: see `create`; the command line buffer is mutable as CreateProcessW requires.
        unsafe {
            let f: Symbol<CreateProcessHooked> = self.lib.get(b"usvfsCreateProcessHooked\0")?;
            let app = wide(exe.as_os_str());
            let mut cmd = wide(OsStr::new(command_line));
            let dir = wide(cwd.as_os_str());
            let mut si: StartupInfoW = std::mem::zeroed();
            si.cb = std::mem::size_of::<StartupInfoW>() as u32;
            let mut pi: ProcessInformation = std::mem::zeroed();
            let ok = f(
                app.as_ptr(),
                cmd.as_mut_ptr(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                0,
                0,
                std::ptr::null_mut(),
                dir.as_ptr(),
                &mut si,
                &mut pi,
            );
            if ok == 0 {
                return Err(UsvfsError::Call("usvfsCreateProcessHooked"));
            }
            Ok(pi)
        }
    }
}

impl Drop for Usvfs {
    fn drop(&mut self) {
        // SAFETY: see `create`.
        unsafe {
            if let Ok(f) = self
                .lib
                .get::<unsafe extern "system" fn()>(b"usvfsDisconnectVFS\0")
            {
                f();
            }
        }
    }
}

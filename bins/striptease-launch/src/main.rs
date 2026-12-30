//! `striptease-launch`: stages the mod setup, mounts the virtual `Data` folder and runs a
//! program inside it. Also acts as the Steam compatibility tool entry point.
//!
//! Commands:
//!   stage <instance> [--profile P] [--full]
//!   run   <instance> [--profile P] [--upper DIR] [--full] [--affinity CPUS] -- <program> [args…]
//!   whiteouts <instance> [--upper DIR]      list overlay deletion markers
//!   doctor                                  check user namespaces / AppArmor
//!   apparmor-profile                        print the AppArmor profile (Ubuntu ≥ 23.10)
//!   steam --proton <proton-script> <verb> [command…]      (called by Steam)
//!   install-compat-tool --instance DIR [--outside-container]
//!   uninstall-compat-tool
//!
//!   prefix-run <instance> [--console] -- <exe> [args…]
//!         runs a program in the game's Wine prefix (no overlay) and waits for it,
//!         e.g. a .NET runtime installer; --console keeps the output of a command line
//!         program and ends it when stdin closes (Linux)
//!   tool  <instance> [--profile P] [--upper DIR] [--cwd DIR] [--steam-app-id N]
//!         [--affinity CPUS] -- <exe> [args…]
//!         runs a Windows program of the instance through the game's runner
//!
//! Mods with a `Root/` folder (Root Builder layout) get it deployed into the game
//! folder: on Linux as a second overlay on the game folder, on Windows as usvfs links.
//!
//! On Windows only `tool` exists; it uses usvfs instead of the overlay.

#[cfg(target_os = "linux")]
mod linux;
#[cfg(windows)]
mod windows;

#[cfg(target_os = "linux")]
fn main() -> std::process::ExitCode {
    linux::main()
}

#[cfg(windows)]
fn main() -> std::process::ExitCode {
    windows::main()
}

#[cfg(not(any(target_os = "linux", windows)))]
fn main() {
    eprintln!("striptease-launch supports Linux and Windows only");
    std::process::exit(1);
}

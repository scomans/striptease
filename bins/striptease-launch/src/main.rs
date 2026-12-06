//! `striptease-launch`: stages the mod setup, mounts the virtual `Data` folder and runs a
//! program inside it. Also acts as the Steam compatibility tool entry point.
//!
//! Commands:
//!   stage <instance> [--profile P] [--full]
//!   run   <instance> [--profile P] [--upper DIR] [--full] -- <program> [args…]
//!   whiteouts <instance> [--upper DIR]      list overlay deletion markers
//!   doctor                                  check user namespaces / AppArmor
//!   apparmor-profile                        print the AppArmor profile (Ubuntu ≥ 23.10)
//!   steam --proton <proton-script> <verb> [command…]      (called by Steam)
//!   install-compat-tool --instance DIR [--outside-container]
//!   uninstall-compat-tool
//!
//! M0 prototype: Linux only.

#[cfg(target_os = "linux")]
mod linux;

#[cfg(target_os = "linux")]
fn main() -> std::process::ExitCode {
    linux::main()
}

#[cfg(not(target_os = "linux"))]
fn main() {
    eprintln!("striptease-launch is Linux-only; Windows uses usvfs (striptease-usvfs)");
    std::process::exit(1);
}

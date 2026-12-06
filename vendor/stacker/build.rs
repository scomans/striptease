// Patched copy of stacker 0.1.25's build script (see vendor/README.md).
//
// Upstream compiles `src/arch/windows.c` for every Windows target. That needs the
// Windows SDK headers, which a Linux host does not have, so `cargo clippy --target
// x86_64-pc-windows-msvc` failed on Linux. Check builds never link, so the C part is
// skipped when the host is not Windows. Real Windows builds are unchanged.
use std::env;

fn main() {
    let target = env::var("TARGET").unwrap();
    let host = env::var("HOST").unwrap_or_default();
    if target.contains("windows") && host.contains("windows") {
        let mut cfg = cc::Build::new();
        cfg.define("WINDOWS", None);
        cfg.file("src/arch/windows.c");
        cfg.include("src/arch").compile("libstacker.a");
    }
}

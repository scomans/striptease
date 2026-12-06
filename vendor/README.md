# Vendored crates

| Crate | Version | License | Why |
|---|---|---|---|
| `stacker` | 0.1.25 | MIT OR Apache-2.0 | Pulled in by libloot → libloadorder → keyvalues-parser → pest. Its build script compiles a five-line C file against `windows.h` for Windows targets, which breaks `cargo clippy --target x86_64-pc-windows-msvc` on a Linux host (no Windows SDK). The only change is in `build.rs`: the C file is compiled only when the host is Windows too. Check builds do not link, and cross-linking MSVC binaries from Linux is not supported anyway. |

| `psm` | 0.1.32 | MIT OR Apache-2.0 | Same chain (stacker → psm). For Windows targets on a non-Windows host its build script assembles GNU-syntax Windows assembly with the host's `cc`, which fails. The patched `build.rs` emits the same `cfg`s as a Windows build and skips assembling when the host is not Windows. |

Remove the `[patch.crates-io]` entries in the workspace `Cargo.toml` and these folders once
upstream builds without the Windows SDK on non-Windows hosts.

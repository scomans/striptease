# S.T.R.I.P.T.E.A.S.E.

> **S**kyrim **T**ool for **R**esolving **I**ncompatibilities, **P**lugins, **T**idying,
> **E**nhancing & **A**utomatically **S**orting **E**verything

An AI-assisted mod manager for **Skyrim SE/AE and Skyrim VR** in the spirit of Mod Organizer 2,
with an Electron/Angular UI and a Rust backend, for **Windows and Linux**.

- Reads and writes the MO2 instance format: existing instances work without migration.
- Windows: usvfs. Linux: hardlink staging + overlayfs in a user namespace, launched through
  Proton via a Steam compatibility tool.

**Status:** Phase 0 (feasibility) done.
The plan (German) is in [PLAN.md](PLAN.md).

## Layout

| Path | Content |
|---|---|
| `crates/striptease-core` | MO2 formats: `ModOrganizer.ini`, `modlist.txt`, profiles |
| `crates/striptease-tree` | Parallel file scan and conflict tree |
| `crates/striptease-skse` | SKSE plugin DLL analysis and compatibility checks |
| `crates/striptease-deploy` | Hardlink staging, Linux overlay mount |
| `crates/striptease-usvfs` | Windows usvfs bindings |
| `crates/striptease-napi` | Node addon used by the Electron app |
| `bins/striptease-launch` | Linux launcher and Steam compatibility tool |
| `bins/striptease-spike` | CLI for benchmarks and analysis |
| `app/` | Electron app (IPC and MCP prototypes) |

## Build

```bash
cargo build --release
```

```bash
cd app && pnpm install && pnpm build:native && pnpm build
```

## License

[GPL-3.0-or-later](LICENSE)

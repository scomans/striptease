# S.T.R.I.P.T.E.A.S.E.

> **S**kyrim **T**ool for **R**esolving **I**ncompatibilities, **P**lugins, **T**idying,
> **E**nhancing & **A**utomatically **S**orting **E**verything

An AI-assisted mod manager for **Skyrim SE/AE and Skyrim VR** in the spirit of Mod Organizer 2,
with an Electron/Angular UI and a Rust backend, for **Windows and Linux**.

- Reads and writes the MO2 instance format: existing instances work without migration.
- Windows: usvfs. Linux: hardlink staging + overlayfs in a user namespace, launched through
  Proton via a Steam compatibility tool.

**Status:** Phase 1 (foundation) done.
The plan (German) is in [PLAN.md](PLAN.md).

## Layout

| Path | Content |
|---|---|
| `crates/data/striptease-core` | MO2 formats: `ModOrganizer.ini`, `modlist.txt`, `meta.ini`, categories, profiles |
| `crates/data/striptease-tree` | Parallel file scan and conflict tree with queries |
| `crates/data/striptease-index` | Index cache (`.striptease/index.db`) and fast profile loading |
| `crates/data/striptease-game` | Game variants (SE/AE, VR) and detection (Steam, GOG, Epic, Heroic, Lutris, Bottles) |
| `crates/data/striptease-knowledge` | Per-instance knowledge base (SQLite + JSON backup) |
| `crates/data/striptease-skse` | SKSE plugin DLL analysis and compatibility checks |
| `crates/actions/striptease-deploy` | Hardlink staging, Linux overlay mount |
| `crates/actions/striptease-usvfs` | Windows usvfs bindings |
| `bins/striptease-napi` | Node addon used by the Electron app |
| `bins/striptease-launch` | Linux launcher and Steam compatibility tool |
| `bins/striptease-spike` | CLI for benchmarks and analysis |
| `app/` | Electron app: main (tRPC), utility process (addon, MCP), Angular renderer, themes |

## Build

```bash
cargo build --release
```

```bash
cd app && pnpm install && pnpm build:native && pnpm start
```

Checks: `cargo fmt --check`, `cargo clippy --workspace --all-targets -- -D warnings`,
`cargo test --workspace`; in `app/`: `pnpm lint`, `pnpm typecheck`, `pnpm build`.
Measurements: `STRIPTEASE_INSTANCE=<instance> pnpm selftest`, `pnpm bench`. Set
`STRIPTEASE_CONFIG_DIR` to keep test runs away from your real app configuration.
Development builds on Linux link the system SQLite (`libsqlite3`); `pnpm build:native`
compiles it in.

## Credits

- **PapaQuillish**: [MO2 Improved – Overall AIO QOL Plugin](https://www.nexusmods.com/skyrimspecialedition/mods/201313)
  inspired many of the planned quality-of-life features (nested separators, mod groups,
  focus mode, hover cards, download tags, SKSE log viewer and more). Only ideas are reused,
  no code or assets.
- **Mod Organizer 2** team and contributors: instance format, usvfs, overall design.
- **MO2-LINT**: model for the Steam compatibility tool.

## License

[GPL-3.0-or-later](LICENSE)

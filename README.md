![S.T.R.I.P.T.E.A.S.E. – Skyrim Mod Manager](docs/assets/banner.jpg)

# S.T.R.I.P.T.E.A.S.E.

> **S**kyrim **T**ool for **R**esolving **I**ncompatibilities, **P**lugins, **T**idying,
> **E**nhancing & **A**utomatically **S**orting **E**verything

An AI-assisted mod manager for **Skyrim SE/AE and Skyrim VR** in the spirit of Mod Organizer 2,
with an Electron/Angular UI and a Rust backend, for **Windows and Linux**.

- Reads and writes the MO2 instance format: existing instances work without migration.
- Windows: usvfs. Linux: hardlink staging + overlayfs in a user namespace, launched through
  Proton via a Steam compatibility tool.
- AI CLIs are first-class users: every analysis and every change is available over MCP, and
  changes go through reviewable change sets with undo.

## Features

- **Mods and plugins**: editable mod and plugin lists, profiles, separators, conflict tree,
  hidden files, overwrite rules, pinned plugins, ESL doctor, LOOT sorting and user rules.
- **Installer**: archive and FOMOD installation with a wizard, BAIN detection, files for the
  game folder (preloaders, ENB, SKSE) deployed at launch, ReShade as a mod, downloads panel.
- **Nexus Mods**: update checks, NXM links, download queue, endorsements, tool installs.
- **Nexus collections (beta)**: installed into a profile of their own, with preview, updates and removal.
- **Analysis**: SKSE plugin compatibility, crash log and freeze reports, SKSE plugin logs, damaged NIF/DDS check,
  load order watch, per-mod findings.
- **Tools**: adapters for xEdit, Synthesis, Pandora, BodySlide, DynDOLOD, xLODGen, lodlite (alpha)
  and others, run in their own overlay with record conflict and log evaluation; Mutagen helper for field-level record diffs.
- **AI**: change sets proposed by the AI and approved by you, mod summaries, categories and
  tags, FOMOD choices with reasons, config file edits, crash and log analysis, game starts, an embedded (and detachable) terminal with your own AI CLI
  (Claude Code by default; Codex, Gemini CLI and opencode also work).

## Screenshots

A real setup with about 1,300 active mods, 1,400 plugins and 150,000 files. Click an image to
see it in full size.

<table>
  <tr>
    <td width="33%" valign="top">
      <a href="docs/screenshots/overview.png"><img src="docs/screenshots/overview.png" alt="Overview"></a><br>
      <b>Overview</b>: what needs attention, with counts that link to the pages
    </td>
    <td width="33%" valign="top">
      <a href="docs/screenshots/mods.png"><img src="docs/screenshots/mods.png" alt="Mods"></a><br>
      <b>Mods</b>: conflict arrows, FOMOD marks, categories, versions
    </td>
    <td width="33%" valign="top">
      <a href="docs/screenshots/plugins.png"><img src="docs/screenshots/plugins.png" alt="Plugins"></a><br>
      <b>Plugins</b>: load order, record conflicts, ESL slots, missing masters, LOOT
    </td>
  </tr>
  <tr>
    <td width="33%" valign="top">
      <a href="docs/screenshots/skse.png"><img src="docs/screenshots/skse.png" alt="SKSE"></a><br>
      <b>SKSE</b>: which SKSE plugins will not load, on the installed game or another version
    </td>
    <td width="33%" valign="top">
      <a href="docs/screenshots/world.png"><img src="docs/screenshots/world.png" alt="World"></a><br>
      <b>World</b>: heatmap of how many mods change each cell
    </td>
    <td width="33%" valign="top">
      <a href="docs/screenshots/updates.png"><img src="docs/screenshots/updates.png" alt="Updates"></a><br>
      <b>Updates</b>: newer versions on Nexus and GitHub, rated by risk
    </td>
  </tr>
  <tr>
    <td width="33%" valign="top">
      <a href="docs/screenshots/tools.png"><img src="docs/screenshots/tools.png" alt="Tools"></a><br>
      <b>Tools</b>: patches, LOD, bodies, animations, cleaning; recent runs can be undone
    </td>
    <td width="33%" valign="top">
      <a href="docs/screenshots/run.png"><img src="docs/screenshots/run.png" alt="Run"></a><br>
      <b>Run</b>: executables with arguments, output mod and CPU affinity
    </td>
    <td width="33%" valign="top">
      <a href="docs/screenshots/archives.png"><img src="docs/screenshots/archives.png" alt="Archives"></a><br>
      <b>Archives</b>: every BSA with its load state and owning mod; searchable contents
    </td>
  </tr>
  <tr>
    <td width="33%" valign="top">
      <a href="docs/screenshots/mod-info.png"><img src="docs/screenshots/mod-info.png" alt="Mod information"></a><br>
      <b>Mod information</b>: what it overwrites and what overwrites it, files, INIs, images
    </td>
    <td width="33%" valign="top">
      <a href="docs/screenshots/overwrite.png"><img src="docs/screenshots/overwrite.png" alt="Overwrite"></a><br>
      <b>Overwrite</b>: rules sort what the game and tools write into the right mods
    </td>
    <td width="33%" valign="top">
      <a href="docs/screenshots/changes.png"><img src="docs/screenshots/changes.png" alt="Changes"></a><br>
      <b>Changes</b>: what the AI proposes waits for your approval
    </td>
  </tr>
  <tr>
    <td width="33%" valign="top">
      <a href="docs/screenshots/collections.png"><img src="docs/screenshots/collections.png" alt="Collections"></a><br>
      <b>Collections</b> (beta): installed Nexus collections, and the mods that still need you
    </td>
    <td width="33%" valign="top">
      <a href="docs/screenshots/collection-preview.png"><img src="docs/screenshots/collection-preview.png" alt="Collection preview"></a><br>
      <b>Collection preview</b>: size and optional mods before anything is downloaded
    </td>
  </tr>
</table>

## Install

Linux (any distro, x86_64, glibc 2.39 or newer; no root needed): installs the AppImage of the
latest release to `~/.local/share/striptease` and adds a launcher entry.

```bash
curl -fsSL https://raw.githubusercontent.com/scomans/striptease/main/install-linux.sh | bash
```

Uninstall with `… | bash -s -- --uninstall`; `--version <x.y.z>` installs a specific release.
A `.deb` and the Windows installer are attached to each
[release](https://github.com/scomans/striptease/releases). The app checks GitHub for new
releases at start and offers to update itself.

## Layout

| Path                                                      | Content                                                                             |
|-----------------------------------------------------------|-------------------------------------------------------------------------------------|
| `crates/data/striptease-core`                             | MO2 formats: `ModOrganizer.ini`, `modlist.txt`, `meta.ini`, categories, profiles    |
| `crates/data/striptease-tree`                             | Parallel file scan and conflict tree with queries                                   |
| `crates/data/striptease-index`                            | Index cache (`.striptease/index.db`) and fast profile loading                       |
| `crates/data/striptease-game`                             | Game variants (SE/AE, VR) and detection (Steam, GOG, Epic, Heroic, Lutris, Bottles) |
| `crates/data/striptease-knowledge`                        | Per-instance knowledge base (SQLite + JSON backup)                                  |
| `crates/data/striptease-skse`                             | SKSE plugin DLL analysis and compatibility checks                                   |
| `crates/data/striptease-formats`                          | BSA, save game, DDS and NIF readers                                                 |
| `crates/actions/striptease-deploy`                        | Hardlink staging, Linux overlay mount                                               |
| `crates/actions/striptease-usvfs`                         | Windows usvfs bindings                                                              |
| `crates/actions/striptease-installer`, `striptease-fomod` | Archive and FOMOD installation                                                      |
| `crates/actions/striptease-changes`                       | Change sets, snapshots, undo                                                        |
| `crates/actions/striptease-nexus`                         | Nexus API client, NXM links, download queue                                         |
| `crates/actions/striptease-collections`                   | Nexus collections: manifest, mod order, patches, update comparison                  |
| `bins/striptease-napi`                                    | Node addon used by the Electron app                                                 |
| `bins/striptease-mcp`                                     | MCP server                                                                          |
| `bins/striptease-launch`                                  | Linux launcher and Steam compatibility tool                                         |
| `bins/striptease-spike`                                   | CLI for benchmarks and analysis                                                     |
| `app/`                                                    | Electron app: main (tRPC), utility process (addon, MCP), Angular renderer, themes   |
| `sidecar/striptease-records`                              | .NET Mutagen helper for record diffs                                                |

Theming notes are in [docs/theming.md](docs/theming.md).

## Build

```bash
cargo build --release
```

```bash
cd app && pnpm install && pnpm build:native && pnpm start
```

Packaging: `cd app && pnpm package` builds the addon and the app and writes an AppImage and a
`.deb` (Linux) or an NSIS installer (Windows) to `app/release/`; `pnpm package:dir` only
produces the unpacked app.

Releasing: write what changed for users in `docs/releases/v<x.y.z>.md` (sections as in the
existing files), commit it to `main`, then push the tag `v<x.y.z>`. The release stops early
when that file is missing.

Checks: `cargo fmt --check`, `cargo clippy --workspace --all-targets -- -D warnings`,
`cargo test --workspace`; in `app/`: `pnpm lint`, `pnpm typecheck`, `pnpm build`.
Measurements: `STRIPTEASE_INSTANCE=<instance> pnpm selftest`, `pnpm bench`. Set
`STRIPTEASE_CONFIG_DIR` to keep test runs away from your real app configuration.
Development builds on Linux link the system SQLite (`libsqlite3`); `pnpm build:native`
compiles it in.

## AI disclosure

This project was developed with the help of an AI coding assistant ([Claude Code](https://claude.com/claude-code) by Anthropic).
Large parts of the code, the tests, the tools and the documentation were written or drafted with it, together with a human
who provided the captured data and uses the integration.

AI-written code can contain mistakes and the protocol notes are inferences, not manufacturer documentation. Please review the
code before you rely on it, and report anything that looks wrong.

- **Back up your instance** (`mods/`, `profiles/`, `ModOrganizer.ini`, `plugins.txt`) before
  pointing S.T.R.I.P.T.E.A.S.E. at it. The tool writes MO2 files in place.
- The AI features (an AI CLI over MCP) only act through change sets that you approve, with undo
  and backups. Still, read a proposal before you apply it: AI suggestions can be wrong.
- The software is provided as is, without warranty, see the [license](LICENSE).

## Credits

- **PapaQuillish**: [MO2 Improved – Overall AIO QOL Plugin](https://www.nexusmods.com/skyrimspecialedition/mods/201313)
  inspired many of the quality-of-life features (nested separators, mod groups,
  focus mode, hover cards, download tags, SKSE log viewer and more). Only ideas are reused,
  no code or assets.
- **Mod Organizer 2** team and contributors: instance format, usvfs, overall design.
- **MO2-LINT**: model for the Steam compatibility tool.

## License

[GPL-3.0-or-later](LICENSE)

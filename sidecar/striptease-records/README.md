# striptease-records

Mutagen helper for field-level record differences (`record_diff` over MCP, PLAN Phase 7).
Without it the app still works: record conflicts are found by the Rust side
(content hashes) and `record_diff` reports differing subrecords instead of fields.

Not part of the Cargo workspace or `pnpm build`, because it needs the .NET SDK.

## Build

1. Install the .NET 10 SDK. Without root: Microsoft's install script into `~/.dotnet`
   (`dotnet-install.sh --channel 10.0 --install-dir ~/.dotnet`, remove again with
   `rm -rf ~/.dotnet`); Arch/CachyOS: `sudo pacman -S dotnet-sdk`; Windows:
   `winget install Microsoft.DotNet.SDK.10`.
2. Publish self-contained into `publish/` (the app finds it there during development; the
   helper then needs no .NET installation to run, about 145 MB):

   ```sh
   cd sidecar/striptease-records
   ~/.dotnet/dotnet publish -c Release -r linux-x64 --self-contained -p:PublishReadyToRun=true -o publish
   ```

   On Windows use `-r win-x64`.
3. Check: `echo '{"id":1,"method":"hello"}' | publish/striptease-records` answers
   `{"id":1,"result":{"protocol":1,"mutagen":"0.54.4.0"}}`. In the app the Tools page
   shows "Record helper: found"; `pnpm test:tools` then also checks field-level diffs.

The app looks for `striptease-records`, `striptease-records.exe` or
`striptease-records.dll` (run with `dotnet`) in `STRIPTEASE_RECORDS` (full path), the
installed helper folder, the app's bundled helpers and this `publish/` folder.

## Protocol

JSON lines over stdin/stdout, see `Program.cs` and `crates/actions/striptease-tools/src/sidecar.rs`.
Protocol version 1: `hello`, `diffRecord`, `diffPlugins`.

## Notes

- Built and checked on 2026-12-07 with .NET SDK 10.0.404 and Mutagen 0.54.4 against
  Skyrim.esm/Update.esm (read only): weapon, game setting, cell and reference diffs look
  right (Update.esm's known fixes show up, localized names resolve), but were not compared
  with xEdit side by side. `<string not found>` marks a localized string that could not be
  resolved.
- Speed: start about 70 ms. First `diffRecord` with a record type about 0.9 s (WEAP),
  0.5 s (CELL), 2 s (REFR: all cells are indexed); later calls a few milliseconds.
  Without a record type the whole plugin is indexed once (about 5 s for Skyrim.esm).
  `diffPlugins` of Skyrim.esm and Update.esm takes about 10 s.
- Left out of comparisons: `Unused*` padding, group timestamps, `MaxHeightData`, and child
  records (a cell's references, landscape and navmeshes, a topic's responses, a
  worldspace's cells), which are compared as records of their own.
- Mutagen only accepts strings files named `<Plugin>_<Language>.STRINGS` with the plugin's
  spelling; the helper renames the lower-case names from the BSAs accordingly.
- The strings cache lives in `<temp>/striptease-records/strings-<hash>` (about 85 MB for
  the base game with all languages) and is rebuilt when an archive changes.

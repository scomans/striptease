# striptease-records

Mutagen helper for field-level record differences (`record_diff` over MCP, PLAN Phase 7).
Without it the app still works: record conflicts are found by the Rust side
(content hashes) and `record_diff` reports differing subrecords instead of fields.

Not part of the Cargo workspace or `pnpm build`, because it needs the .NET SDK.

## Build

1. Install the .NET 9 SDK (Linux: the distribution package `dotnet-sdk-9.0`, or
   <https://dot.net>; Windows: `winget install Microsoft.DotNet.SDK.9`).
2. Publish into `publish/` (the app finds it there during development):

   ```sh
   cd sidecar/striptease-records
   dotnet publish -c Release -o publish
   ```

   For a copy without a .NET installation on the target machine add
   `--self-contained -r linux-x64` (or `win-x64`).
3. Check: `echo '{"id":1,"method":"hello"}' | publish/striptease-records` answers
   `{"id":1,"result":{"protocol":1,"mutagen":"…"}}`. In the app the Tools page shows
   "Record helper: found".

The app looks for `striptease-records`, `striptease-records.exe` or
`striptease-records.dll` (run with `dotnet`) in `STRIPTEASE_RECORDS` (full path), the
installed helper folder, the app's bundled helpers and this `publish/` folder.

## Protocol

JSON lines over stdin/stdout, see `Program.cs` and `crates/striptease-tools/src/sidecar.rs`.
Protocol version 1: `hello`, `diffRecord`, `diffPlugins`.

## Status

Written without a .NET SDK on the development machine: it has not been compiled yet.
The Mutagen version is pinned (0.54.4); if the build fails on an API detail, the parts
that touch Mutagen are `ModCache` (opening overlays, enumerating records) and the type
switch at the top of `Flatten.Walk`.

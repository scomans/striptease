---
title: "App updates come straight from GitHub releases, no proxy"
author: Scomans
date: 2026-12-15
branch: main
cost: { minutes: 1, tokens: 1333 }
id: l-69284d83
scope: repo
status: active
src: agent
---

## Decided
- electron-updater with the `github` provider (electron-builder.yml `publish`) instead of landing's own update proxy (apps/hatch) with a `generic` feed. The repo is public, so the app reads latest.yml / latest-linux.yml of the newest non-prerelease GitHub release directly.
- The release workflow sets the package version from the tag (`pnpm pkg set version`) and uploads latest.yml, latest-linux.yml and the .exe.blockmap next to the installers. Without the version step every build would be 0.0.1 and never see an update.
- Artifact names have no spaces (striptease-<v>-setup.exe, striptease-<v>-x86_64.AppImage, striptease-<v>-amd64.deb): GitHub renames assets with spaces, and the names in latest*.yml would no longer match.
- latest-linux.yml lists both AppImage and .deb; electron-updater picks the matching one (deb via the package-type marker electron-builder writes).

## Not taken over from landing
- landing's extra P-256 signature check (Infisical KMS, `<file>.p256`): integrity here rests on the sha512 in latest.yml from the same release, i.e. on GitHub and HTTPS. Installers are unsigned, so NsisUpdater does no publisher check either.

## Watch out
- Updater is off in development (`process.defaultApp`) and in selftest/bench; `isUpdaterActive()` is false for linux-unpacked or a Linux build run outside its AppImage/.deb.
- A failed check (no releases yet: "No published versions on GitHub", offline, rate limit) is only logged; the renderer shows nothing.

## Linux installer
- install-linux.sh (repo root, adapted from landing's apps/runway/public/install-linux.sh) reads latest-linux.yml of the release to get the AppImage name and sha512, so it needs no GitHub API call (no rate limit) and checks the download. It installs to ~/.local/share/striptease/striptease.AppImage, a user-writable fixed path, so AppImageUpdater can replace it in place.
- nxmCommand() in app/src/main/main.ts uses $APPIMAGE: process.execPath inside an AppImage is the temporary /tmp/.mount_* path, which is gone after the app quits.
- STRIPTEASE_RELEASES_URL points the installer at a local server for testing (python3 -m http.server in app/release).

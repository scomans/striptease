#!/usr/bin/env bash
# Installs S.T.R.I.P.T.E.A.S.E. on any Linux distro: downloads the AppImage of the latest GitHub
# release, checks it against the sha512 in the release's update feed (latest-linux.yml), puts it
# in a user-writable location (so the in-app updater can replace it) and adds a launcher entry
# and icon. No root required.
#
#   curl -fsSL https://raw.githubusercontent.com/scomans/striptease/main/install-linux.sh | bash
#   curl -fsSL https://raw.githubusercontent.com/scomans/striptease/main/install-linux.sh | bash -s -- --uninstall
#
# Options:
#   --version <x.y.z>   install a specific version (e.g. 0.2.0 or v0.2.0) instead of the latest
#   --file <path>       install from a local AppImage instead of downloading
#   --uninstall         remove the app again (your settings stay)
#   -h, --help          show this help
set -euo pipefail

REPO="scomans/striptease"
VERSION="latest"
APP_NAME="S.T.R.I.P.T.E.A.S.E."
APP_ID="striptease"

DATA_HOME="${XDG_DATA_HOME:-$HOME/.local/share}"
CONFIG_HOME="${XDG_CONFIG_HOME:-$HOME/.config}"
INSTALL_DIR="$DATA_HOME/$APP_ID"
APPIMAGE_PATH="$INSTALL_DIR/$APP_ID.AppImage"
ICON_FILE="$INSTALL_DIR/$APP_ID.png"
DESKTOP_DIR="$DATA_HOME/applications"
DESKTOP_FILE="$DESKTOP_DIR/$APP_ID.desktop"
ICON_BASE="$DATA_HOME/icons/hicolor"

LOCAL_FILE=""
UNINSTALL=0

log() { printf '\033[1;34m==>\033[0m %s\n' "$*" >&2; }
warn() { printf '\033[1;33mwarning:\033[0m %s\n' "$*" >&2; }
die() {
  printf '\033[1;31merror:\033[0m %s\n' "$*" >&2
  exit 1
}

usage() {
  cat <<'USAGE'
Usage: bash -s -- [options]   (or: ./install-linux.sh [options])
  --version <x.y.z>   install a specific version (e.g. 0.2.0 or v0.2.0) instead of the latest
  --file <path>       install from a local AppImage instead of downloading
  --uninstall         remove the app again (your settings stay)
  -h, --help          show this help
USAGE
}

# Everything runs inside main() so a truncated download can never execute half a script.
main() {
  while [ $# -gt 0 ]; do
    case "$1" in
      --version)
        VERSION="${2:-}"
        [ -n "$VERSION" ] || die "--version needs a value"
        shift 2
        ;;
      --file)
        LOCAL_FILE="${2:-}"
        [ -n "$LOCAL_FILE" ] || die "--file needs a value"
        shift 2
        ;;
      --uninstall)
        UNINSTALL=1
        shift
        ;;
      -h | --help)
        usage
        exit 0
        ;;
      *) die "unknown option: $1" ;;
    esac
  done

  refresh_desktop() {
    command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database "$DESKTOP_DIR" >/dev/null 2>&1 || true
    command -v gtk-update-icon-cache >/dev/null 2>&1 && gtk-update-icon-cache -q -t "$ICON_BASE" >/dev/null 2>&1 || true
    command -v kbuildsycoca6 >/dev/null 2>&1 && kbuildsycoca6 >/dev/null 2>&1 || true
  }

  if [ "$UNINSTALL" = 1 ]; then
    log "Removing $APP_NAME"
    rm -rf "$INSTALL_DIR"
    rm -f "$DESKTOP_FILE"
    find "$ICON_BASE" -name "$APP_ID.png" -delete 2>/dev/null || true
    refresh_desktop
    log "Done. Your settings in $CONFIG_HOME/$APP_ID and your MO2 instances were left untouched."
    exit 0
  fi

  [ "$(uname -s)" = "Linux" ] || die "this installer only supports Linux"
  case "$(uname -m)" in
    x86_64 | amd64) ;;
    *) die "unsupported architecture $(uname -m): only x86_64 builds are published" ;;
  esac

  # The release is built on ubuntu-latest (24.04, glibc 2.39), and the native addon links against
  # it. Keep in sync with the runner in .github/workflows/release.yml.
  GLIBC="$(getconf GNU_LIBC_VERSION 2>/dev/null | awk '{print $2}')"
  if [ -n "$GLIBC" ] && [ "$(printf '%s\n2.39\n' "$GLIBC" | sort -V | head -n1)" != "2.39" ]; then
    die "glibc $GLIBC is too old: $APP_NAME needs glibc 2.39 or newer (Ubuntu 24.04 / Debian 13 / Fedora 40 or newer)"
  fi

  fetch() { # fetch <url> <output file>
    if command -v curl >/dev/null 2>&1; then
      curl -fsSL --retry 3 "$1" -o "$2"
    elif command -v wget >/dev/null 2>&1; then
      wget -q "$1" -O "$2"
    else
      die "curl or wget is required"
    fi
  }

  TMP="$(mktemp -d)"
  trap 'rm -rf "$TMP"' EXIT

  # --- get the AppImage -------------------------------------------------------------------------
  if [ -n "$LOCAL_FILE" ]; then
    [ -f "$LOCAL_FILE" ] || die "file not found: $LOCAL_FILE"
    cp "$LOCAL_FILE" "$TMP/app.AppImage"
  else
    if [ "$VERSION" = "latest" ]; then
      BASE_URL="https://github.com/$REPO/releases/latest/download"
    else
      BASE_URL="https://github.com/$REPO/releases/download/v${VERSION#v}"
    fi
    # Overridable for testing against a local server.
    BASE_URL="${STRIPTEASE_RELEASES_URL:-$BASE_URL}"
    # The update feed the app itself reads names the AppImage and its sha512.
    fetch "$BASE_URL/latest-linux.yml" "$TMP/latest-linux.yml" || die "no release found at $BASE_URL (is there a published release?)"
    FEED_VERSION="$(sed -n 's/^version: *//p' "$TMP/latest-linux.yml" | tr -d "'\"")"
    FILE_NAME="$(sed -n 's/^path: *//p' "$TMP/latest-linux.yml" | tr -d "'\"")"
    EXPECTED_SHA="$(sed -n 's/^sha512: *//p' "$TMP/latest-linux.yml" | tr -d "'\"")"
    case "$FILE_NAME" in
      *.AppImage) ;;
      *) die "the release feed names no AppImage (path: $FILE_NAME)" ;;
    esac
    log "Downloading $APP_NAME $FEED_VERSION"
    fetch "$BASE_URL/$FILE_NAME" "$TMP/app.AppImage" || die "download failed: $BASE_URL/$FILE_NAME"
    if command -v openssl >/dev/null 2>&1; then
      ACTUAL_SHA="$(openssl dgst -sha512 -binary "$TMP/app.AppImage" | base64 -w0)"
      [ "$ACTUAL_SHA" = "$EXPECTED_SHA" ] || die "checksum mismatch: the download does not match latest-linux.yml"
    else
      warn "openssl not found, skipping the checksum check"
    fi
  fi

  # sanity check: AppImages are ELF files
  [ "$(head -c 4 "$TMP/app.AppImage" | od -An -c | tr -d ' ')" = '177ELF' ] || die "the file is not an AppImage"
  chmod +x "$TMP/app.AppImage"

  # --- extract desktop entry + icon (works without FUSE) ----------------------------------------
  log "Reading desktop integration data"
  (cd "$TMP" && ./app.AppImage --appimage-extract >/dev/null 2>&1 </dev/null) || die "could not extract the AppImage"
  EXTRACTED="$TMP/squashfs-root"
  SRC_DESKTOP="$(find "$EXTRACTED" -maxdepth 1 -name '*.desktop' | head -n1)"
  [ -n "$SRC_DESKTOP" ] || die "no .desktop file found inside the AppImage"

  # --- install ------------------------------------------------------------------------------------
  log "Installing to $APPIMAGE_PATH"
  mkdir -p "$INSTALL_DIR" "$DESKTOP_DIR"
  mv -f "$TMP/app.AppImage" "$APPIMAGE_PATH"

  # Current AppImage runtimes only need fusermount (libfuse2 is no longer required). Without it the
  # AppImage can't mount itself, so fall back to extract-and-run (slower start).
  EXEC_PREFIX=""
  if ! command -v fusermount >/dev/null 2>&1 && ! command -v fusermount3 >/dev/null 2>&1; then
    log "fusermount not found - the launcher will use APPIMAGE_EXTRACT_AND_RUN (slower start)"
    EXEC_PREFIX="env APPIMAGE_EXTRACT_AND_RUN=1 "
  fi

  # Icon (install the largest PNG we can find under the app id)
  ICON_SRC=""
  ICON_FILE_FOR_DESKTOP="$APP_ID"
  for candidate in "$EXTRACTED/$APP_ID.png" "$EXTRACTED/.DirIcon"; do
    [ -f "$candidate" ] || continue
    if [ -z "$ICON_SRC" ] || [ "$(wc -c <"$candidate")" -gt "$(wc -c <"$ICON_SRC")" ]; then ICON_SRC="$candidate"; fi
  done
  if [ -n "$ICON_SRC" ]; then
    SIZE="$(od -An -j16 -N4 -tu1 "$ICON_SRC" | awk '{print $1*16777216+$2*65536+$3*256+$4}')"
    case "$SIZE" in '' | 0 | *[!0-9]*) SIZE=256 ;; esac
    mkdir -p "$ICON_BASE/${SIZE}x${SIZE}/apps"
    cp -f "$ICON_SRC" "$ICON_BASE/${SIZE}x${SIZE}/apps/$APP_ID.png"
    # Menus without a full icon theme (no index.theme in the user hicolor dir) need an absolute path
    cp -f "$ICON_SRC" "$ICON_FILE"
    ICON_FILE_FOR_DESKTOP="$ICON_FILE"
  fi

  # Desktop entry: point Exec at the installed AppImage (with X11, like the app's own nxm handler
  # in src/main/main.ts), keep everything else.
  {
    grep -v -E '^(Exec|TryExec|Icon)=' "$SRC_DESKTOP"
    echo "Exec=${EXEC_PREFIX}\"$APPIMAGE_PATH\" --ozone-platform=x11 %U"
    echo "TryExec=$APPIMAGE_PATH"
    echo "Icon=${ICON_FILE_FOR_DESKTOP}"
  } >"$DESKTOP_FILE"
  chmod 644 "$DESKTOP_FILE"

  refresh_desktop

  log "Installed $APP_NAME. Start it from your application launcher or run:"
  echo "    \"$APPIMAGE_PATH\" --ozone-platform=x11" >&2
  echo "Updates are offered inside the app. Uninstall by re-running the installer with: bash -s -- --uninstall" >&2
}

main "$@"

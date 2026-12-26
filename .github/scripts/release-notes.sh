#!/usr/bin/env bash
# Prints a release's notes: direct links to the installers, so nobody has to find them in the
# asset list at the bottom of the page, then the changelog from docs/releases/<tag>.md.
# Fails when that file is missing or empty.
# Usage: release-notes.sh <tag> [owner/repo]
set -euo pipefail
tag="$1"
repo="${2:-${GITHUB_REPOSITORY:-scomans/striptease}}"
v="${tag#v}"
changelog="$(dirname "$0")/../../docs/releases/${tag}.md"
if ! grep -q '[^[:space:]]' "$changelog" 2>/dev/null; then
  echo "::error::No changelog for ${tag}: write docs/releases/${tag}.md, commit it and move the tag there." >&2
  exit 1
fi
base="https://github.com/${repo}/releases/download/${tag}"

cat <<MD
## Download

**Windows:** [**striptease-${v}-setup.exe**](${base}/striptease-${v}-setup.exe) (installer)

**Linux** (any distro, no root needed): run this in a terminal. It installs the app, adds a launcher entry and keeps it updatable.

\`\`\`bash
curl -fsSL https://raw.githubusercontent.com/${repo}/main/install-linux.sh | bash -s -- --version ${v}
\`\`\`

Prefer to do it by hand? [striptease-${v}-x86_64.AppImage](${base}/striptease-${v}-x86_64.AppImage) (make it executable and run it) or, for Debian/Ubuntu, [striptease-${v}-amd64.deb](${base}/striptease-${v}-amd64.deb).

To verify a download: each installer has its own SHA-256 checksum file next to it, named like the installer plus \`.sha256\` (with both files in one folder, \`sha256sum -c <installer>.sha256\` checks it).

The other files (\`latest*.yml\`, \`.blockmap\`) are only used by the app's built-in updater; you do not need them.

---

MD
cat "$changelog"

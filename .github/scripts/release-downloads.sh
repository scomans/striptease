#!/usr/bin/env bash
# Prints the "Downloads" block that opens every release's notes: direct links to the
# installers, so nobody has to find them in the asset list at the bottom of the page.
# Usage: release-downloads.sh <tag> [owner/repo]
set -euo pipefail
tag="$1"
repo="${2:-${GITHUB_REPOSITORY:-scomans/striptease}}"
v="${tag#v}"
base="https://github.com/${repo}/releases/download/${tag}"

cat <<MD
## Download

**Windows:** [**striptease-${v}-setup.exe**](${base}/striptease-${v}-setup.exe) (installer)

**Linux** (any distro, no root needed): run this in a terminal. It installs the app, adds a launcher entry and keeps it updatable.

\`\`\`bash
curl -fsSL https://raw.githubusercontent.com/${repo}/main/install-linux.sh | bash -s -- --version ${v}
\`\`\`

Prefer to do it by hand? [striptease-${v}-x86_64.AppImage](${base}/striptease-${v}-x86_64.AppImage) (make it executable and run it) or, for Debian/Ubuntu, [striptease-${v}-amd64.deb](${base}/striptease-${v}-amd64.deb).

To verify a download: [SHA256SUMS](${base}/SHA256SUMS) lists the SHA-256 hash of every file (\`sha256sum -c SHA256SUMS --ignore-missing\` checks the ones you have). Each installer also has its own checksum file next to it, named like the installer plus \`.sha256\`.

The other files (\`latest*.yml\`, \`.blockmap\`) are only used by the app's built-in updater; you do not need them.

---

MD

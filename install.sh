#!/bin/sh
# OpenEZ Graph install script (macOS, Linux): downloads the standalone openez executable from
# the latest GitHub release, checks its SHA-256 (and, when the GitHub CLI is available, its build
# provenance) and puts it in ~/.local/bin. No Bun or Node needed.
#   curl -fsSL https://raw.githubusercontent.com/asta-nguyen/openez-graph/main/install.sh | sh
#   curl -fsSL .../install.sh | sh -s -- claude      # also run `openez setup claude`
# Without an agent argument the script configures nothing and prints the `openez setup` command.
# Environment: OPENEZ_VERSION=1.8.0 (default: latest release), OPENEZ_INSTALL_DIR=<dir>,
# OPENEZ_DOWNLOAD_BASE=<url of a directory with the archives and SHA256SUMS> (a mirror).
# Files fetched with curl carry no macOS quarantine flag, so Gatekeeper does not block the
# (ad-hoc signed) executable.

set -eu

REPO="asta-nguyen/openez-graph"
INSTALL_DIR="${OPENEZ_INSTALL_DIR:-$HOME/.local/bin}"
# Last release published without build provenance attestations (see "Build provenance" below).
LAST_UNATTESTED_VERSION="1.8.0"
agent="${1:-}"

BOLD="\033[1m"
GREEN="\033[32m"
RED="\033[31m"
YELLOW="\033[33m"
RESET="\033[0m"

info() { printf "${BOLD}${GREEN}✓${RESET} %s\n" "$1"; }
warn() { printf "${BOLD}${YELLOW}⚠${RESET} %s\n" "$1"; }
error() { printf "${BOLD}${RED}✗${RESET} %s\n" "$1" >&2; }

# ── Platform ──
case "$(uname -s)" in
  Darwin) os="darwin" ;;
  Linux) os="linux" ;;
  *)
    error "Unsupported system $(uname -s). On Windows, use install.ps1."
    exit 1
    ;;
esac
case "$(uname -m)" in
  arm64 | aarch64) arch="arm64" ;;
  x86_64 | amd64) arch="x64" ;;
  *)
    error "Unsupported CPU $(uname -m)."
    exit 1
    ;;
esac
# Rosetta reports x86_64 on Apple Silicon; prefer the native build there.
if [ "$os" = "darwin" ] && [ "$arch" = "x64" ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)" = "1" ]; then
  arch="arm64"
fi
target="$os-$arch"
archive="openez-$target.tar.gz"

# Succeeds when version $1 is newer than version $2 (major.minor.patch; a -prerelease suffix is
# ignored, so 1.9.0-rc.1 counts as newer than 1.8.0).
version_gt() {
  awk -v a="$1" -v b="$2" 'BEGIN {
    split(a, x, /[.-]/); split(b, y, /[.-]/)
    for (i = 1; i <= 3; i++) { if (x[i] + 0 > y[i] + 0) exit 0; if (x[i] + 0 < y[i] + 0) exit 1 }
    exit 1
  }'
}

# Succeeds for a plain release version (1.8.0, or 1.9.0-rc.1). Any other version string is checked
# for build provenance like a new release, never skipped as an old one.
is_release_version() {
  printf '%s\n' "$1" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$'
}

# Resolve "latest" to a version once, so the archive, SHA256SUMS and the provenance check all
# refer to the same release. With a mirror and no OPENEZ_VERSION the version stays unknown.
version="${OPENEZ_VERSION:-}"
version="${version#v}"
if [ -z "$version" ] && [ -z "${OPENEZ_DOWNLOAD_BASE:-}" ]; then
  latest=$(curl -fsSLI -o /dev/null -w '%{url_effective}' "https://github.com/$REPO/releases/latest") || latest=""
  version="${latest##*/releases/tag/v}"
  case "$version" in
    "" | */*)
      error "Could not find the latest release of $REPO."
      echo "  Set OPENEZ_VERSION, or install with npm: npm install -g @openez-graph/cli"
      exit 1
      ;;
  esac
fi
if [ -n "${OPENEZ_DOWNLOAD_BASE:-}" ]; then
  base="$OPENEZ_DOWNLOAD_BASE"
else
  base="https://github.com/$REPO/releases/download/v$version"
fi

# ── Download and verify ──
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

echo "Downloading $archive${version:+ (v$version)}..."
if ! curl -fsSL "$base/$archive" -o "$work/$archive"; then
  error "Download failed: $base/$archive"
  echo "  Check that a release exists for $target, or install with npm: npm install -g @openez-graph/cli"
  exit 1
fi
curl -fsSL "$base/SHA256SUMS" -o "$work/SHA256SUMS"

expected=$(grep " $archive\$" "$work/SHA256SUMS" | cut -d' ' -f1)
if command -v sha256sum >/dev/null 2>&1; then
  actual=$(sha256sum "$work/$archive" | cut -d' ' -f1)
else
  actual=$(shasum -a 256 "$work/$archive" | cut -d' ' -f1)
fi
if [ -z "$expected" ] || [ "$expected" != "$actual" ]; then
  error "SHA-256 mismatch for $archive; not installing."
  exit 1
fi
info "Checksum verified"

# ── Build provenance ──
# Releases after v$LAST_UNATTESTED_VERSION carry a GitHub build provenance attestation for every
# archive, signed by .github/workflows/release.yml. GitHub looks attestations up by the file's
# digest, so a tampered archive and a release that predates attestations get the same answer
# ("no attestations found"). Skipping whenever GitHub reports none would therefore let a tampered
# archive through; the decision goes by version instead. For versions after
# LAST_UNATTESTED_VERSION, and for a mirror whose version is unknown, a failed check stops the
# install; older versions install with a notice and the SHA-256 check only. The check needs a
# GitHub CLI with `gh attestation`, signed in to github.com; without it the script says so and
# relies on the SHA-256.
if ! command -v gh >/dev/null 2>&1; then
  warn "GitHub CLI (gh) not found; build provenance not checked (SHA-256 only)."
elif [ -n "$version" ] && is_release_version "$version" && ! version_gt "$version" "$LAST_UNATTESTED_VERSION"; then
  warn "v$version predates build attestations; checked SHA-256 only."
elif ! gh auth status --hostname github.com >/dev/null 2>&1; then
  warn "gh is not signed in to github.com; build provenance not checked (SHA-256 only)."
  echo "  Run 'gh auth login' to have this script verify it."
elif [ -n "$version" ] && ! gh attestation verify --help 2>/dev/null | grep -q -- '--source-ref'; then
  # gh releases before 2.68 pass `gh auth status` but lack `gh attestation` or its --source-ref
  # flag, so they cannot run the check below for a known version. Without a version the check
  # runs without --source-ref, and a gh too old for it fails the install as before.
  warn "gh is too old to verify build provenance; checked SHA-256 only."
  echo "  Update the GitHub CLI to have this script verify it."
else
  source_ref=""
  if [ -n "$version" ]; then
    source_ref="--source-ref=refs/tags/v$version"
  fi
  if gh attestation verify "$work/$archive" --hostname github.com --repo "$REPO" \
    --signer-workflow "$REPO/.github/workflows/release.yml" ${source_ref:+"$source_ref"} \
    >"$work/attestation.log" 2>&1; then
    info "Build provenance verified (gh attestation verify)"
  else
    error "Build provenance check failed for $archive; not installing."
    sed 's/^/  /' "$work/attestation.log" >&2
    if [ -z "$version" ]; then
      echo "  For a release up to v$LAST_UNATTESTED_VERSION from a mirror, set OPENEZ_VERSION." >&2
    fi
    exit 1
  fi
fi

# -o: the files belong to the user running the script, not to the uid stored in the archive.
tar -xzof "$work/$archive" -C "$work"
mkdir -p "$INSTALL_DIR"
mv "$work/openez" "$INSTALL_DIR/openez"
chmod 755 "$INSTALL_DIR/openez"
info "Installed $("$INSTALL_DIR/openez" --version 2>/dev/null || echo openez) to $INSTALL_DIR/openez"

case ":$PATH:" in
  *":$INSTALL_DIR:"*) ;;
  *)
    warn "$INSTALL_DIR is not in your PATH"
    echo "  Add it: echo 'export PATH=\"$INSTALL_DIR:\$PATH\"' >> ~/.profile"
    ;;
esac

# ── Agent setup ──
# Only the agent named on the command line is configured; nothing is detected or changed otherwise.
echo ""
if [ -n "$agent" ]; then
  echo "Configuring $agent..."
  if "$INSTALL_DIR/openez" setup "$agent"; then
    echo ""
    info "OpenEZ Graph installed. Restart $agent to load the MCP server."
  else
    warn "Setup for $agent failed (see above). 'openez setup --help' lists the supported agents."
  fi
else
  info "OpenEZ Graph installed. Next, from the project you want indexed, run:"
  echo "  openez setup <agent> ."
  echo "  <agent>: claude, codex, opencode, gemini, devin, copilot, antigravity, cursor (Grok Build CLI), kiro"
  echo "Then restart the agent to load the MCP server."
fi

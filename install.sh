#!/bin/sh
# OpenEZ Graph install script (macOS, Linux): downloads the standalone openez executable from
# the latest GitHub release, checks its SHA-256 and puts it in ~/.local/bin. No Bun or Node needed.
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

if [ -n "${OPENEZ_DOWNLOAD_BASE:-}" ]; then
  base="$OPENEZ_DOWNLOAD_BASE"
elif [ -n "${OPENEZ_VERSION:-}" ]; then
  base="https://github.com/$REPO/releases/download/v${OPENEZ_VERSION#v}"
else
  base="https://github.com/$REPO/releases/latest/download"
fi

# ── Download and verify ──
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

echo "Downloading $archive..."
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

tar -xzf "$work/$archive" -C "$work"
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
    warn "Setup for $agent failed; run 'openez setup $agent' later"
  fi
else
  info "OpenEZ Graph installed. Next, from the project you want indexed, run:"
  echo "  openez setup <agent> ."
  echo "  <agent>: claude, codex, opencode, gemini, devin, copilot, antigravity, cursor (Grok Build CLI), kiro"
  echo "Then restart the agent to load the MCP server."
fi

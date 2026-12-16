#!/usr/bin/env bash
# Signs and notarizes a macOS openez executable so Gatekeeper lets it run after download.
# Run it on a Mac with Xcode command line tools and an Apple Developer account:
#   1. A "Developer ID Application" certificate in the login keychain.
#   2. Notary credentials stored once with:
#        xcrun notarytool store-credentials openez-notary --apple-id <id> --team-id <team>
#   apps/cli/scripts/sign-macos.sh <executable> "Developer ID Application: <Name> (<TEAM>)" [profile]
# Bun's runtime compiles JavaScript at run time, so the hardened runtime needs the JIT
# entitlements below or the signed executable crashes on start.
set -euo pipefail

binary=$1
identity=$2
profile=${3:-openez-notary}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

cat >"$work/entitlements.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>com.apple.security.cs.allow-jit</key>
  <true/>
  <key>com.apple.security.cs.allow-unsigned-executable-memory</key>
  <true/>
  <key>com.apple.security.cs.disable-executable-page-protection</key>
  <true/>
  <key>com.apple.security.cs.allow-dyld-environment-variables</key>
  <true/>
  <key>com.apple.security.cs.disable-library-validation</key>
  <true/>
</dict>
</plist>
PLIST

codesign --force --timestamp --options runtime \
  --entitlements "$work/entitlements.plist" --sign "$identity" "$binary"
codesign --verify --strict --verbose=2 "$binary"

# notarytool takes a zip; a bare executable cannot be stapled, so Gatekeeper checks the
# ticket online on first run.
ditto -c -k --keepParent "$binary" "$work/openez.zip"
xcrun notarytool submit "$work/openez.zip" --keychain-profile "$profile" --wait

"$binary" --version
echo "Signed and notarized $binary"

#!/usr/bin/env bash
# Validate the copies users install from the DMG and receive through auto-update.
set -euo pipefail
arch=${1:?expected arm64 or x64}
case "$arch" in
  arm64) cpu=arm64 ;;
  x64) cpu=x86_64 ;;
  *) exit 2 ;;
esac
case "${MAC_SIGNING_MODE:?Missing macOS signing mode}" in
  developer-id)
    : "${APPLE_TEAM_ID:?Missing signing team ID}"
    [[ "$APPLE_TEAM_ID" =~ ^[A-Z0-9]{10}$ ]]
    ;;
  self-signed) ;;
  *) echo "Unknown macOS signing mode" >&2; exit 1 ;;
esac
version=$(node -p "require('./package.json').version")
base="dist/Samma-$version-$arch"
scratch=$(mktemp -d)
mountpoint="$scratch/installer"
mounted=false
cleanup() {
  if $mounted; then hdiutil detach "$mountpoint" || return 1; fi
  rm -rf "$scratch"
}
trap cleanup EXIT

verify_app() {
  local app=$1
  if [[ "$MAC_SIGNING_MODE" == self-signed ]]; then
    node scripts/lib/macReleaseSigning.js verify "$app"
  else
    codesign --verify --deep --strict --verbose=2 "$app"
    codesign --verify -R="anchor apple generic and identifier \"com.corvolabs.samma\" and certificate leaf[subject.OU] = \"$APPLE_TEAM_ID\" and certificate leaf[field.1.2.840.113635.100.6.1.13] exists" "$app"
    xcrun stapler validate "$app"
    spctl --assess --type execute --verbose=2 "$app"
  fi
  [[ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$app/Contents/Info.plist")" == "$version" ]]
  lipo -verify_arch "$cpu" "$app/Contents/MacOS/Samma"
  lipo -verify_arch "$cpu" "$app/Contents/Resources/bin/macos-click-listener"
}

ditto -x -k "$base.zip" "$scratch/update"
verify_app "$scratch/update/Samma.app"
mkdir "$mountpoint"
hdiutil attach "$base.dmg" -readonly -nobrowse -mountpoint "$mountpoint"
mounted=true
verify_app "$mountpoint/Samma.app"
node scripts/stage-macos-update.cjs "$arch" "$scratch/update/Samma.app/Contents/Resources/app-update.yml"

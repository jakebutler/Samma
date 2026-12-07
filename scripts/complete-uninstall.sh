#!/usr/bin/env bash

set -euo pipefail

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

echo "This script will stop Samma, remove the installed app, and delete caches, databases, and preferences."
read -r -p "Continue with the full uninstall? [y/N]: " confirm
if [[ ! "$confirm" =~ ^[Yy]$ ]]; then
  echo "Aborted."
  exit 0
fi

remove_target() {
  local target="$1"
  if [[ -e "$target" ]]; then
    echo "Removing $target"
    rm -rf "$target" 2>/dev/null || sudo rm -rf "$target"
  fi
}

echo "Stopping running Samma/Electron processes..."
pkill -f "Samma" 2>/dev/null || true
pkill -f "samma" 2>/dev/null || true
pkill -f "Electron Helper.*Samma" 2>/dev/null || true

echo "Removing /Applications/Samma.app (requires admin)..."
remove_target "/Applications/Samma.app"

# Current names first, then every name earlier releases shipped under
# (OpenWhispr upstream, and the pre-rename Gransper fork) so a full
# uninstall still clears data the startup migration kept as backup.
echo "Purging Application Support data..."
remove_target "$HOME/Library/Application Support/Samma"
remove_target "$HOME/Library/Application Support/samma"
remove_target "$HOME/Library/Application Support/Samma-development"
remove_target "$HOME/Library/Application Support/Samma-staging"
remove_target "$HOME/Library/Application Support/com.corvolabs.samma"
remove_target "$HOME/Library/Application Support/Gransper"
remove_target "$HOME/Library/Application Support/Gransper-development"
remove_target "$HOME/Library/Application Support/Gransper-staging"
remove_target "$HOME/Library/Application Support/com.corvolabs.gransper"
remove_target "$HOME/Library/Application Support/OpenWhispr"
remove_target "$HOME/Library/Application Support/open-whispr"
remove_target "$HOME/Library/Application Support/OpenWhispr-development"
remove_target "$HOME/Library/Application Support/OpenWhispr-staging"
remove_target "$HOME/Library/Application Support/com.openwhispr"
remove_target "$HOME/Library/Application Support/com.openwhispr.OpenWhispr"
remove_target "$HOME/.samma/cli-bridge.json"
remove_target "$HOME/.gransper/cli-bridge.json"
remove_target "$HOME/.openwhispr/cli-bridge.json"

echo "Removing caches, logs, and saved state..."
remove_target "$HOME/Library/Caches/samma"
remove_target "$HOME/Library/Caches/samma-updater"
remove_target "$HOME/Library/Caches/open-whispr"
remove_target "$HOME/Library/Caches/open-whispr-updater"
# Current bundle ID first, then the ones older releases used
for bundle_id in com.corvolabs.samma com.corvolabs.gransper com.gizmolabs.openwhispr com.herotools.openwispr com.openwhispr.OpenWhispr; do
  remove_target "$HOME/Library/Caches/$bundle_id"
  remove_target "$HOME/Library/Caches/$bundle_id.ShipIt"
  remove_target "$HOME/Library/HTTPStorages/$bundle_id"
  remove_target "$HOME/Library/Preferences/$bundle_id.plist"
  remove_target "$HOME/Library/Saved Application State/$bundle_id.savedState"
done
remove_target "$HOME/Library/Preferences/com.samma.helper.plist"
remove_target "$HOME/Library/Preferences/com.openwhispr.helper.plist"
remove_target "$HOME/Library/Logs/Samma"
remove_target "$HOME/Library/Logs/Gransper"
remove_target "$HOME/Library/Logs/OpenWhispr"

echo "Cleaning temporary files..."
shopt -s nullglob
for tmp in /tmp/samma* /tmp/gransper* /tmp/openwhispr* /tmp/open-whispr*; do
  remove_target "$tmp"
done
for crash in "$HOME/Library/Application Support/CrashReporter"/Samma_* "$HOME/Library/Application Support/CrashReporter"/Gransper_* "$HOME/Library/Application Support/CrashReporter"/OpenWhispr_*; do
  remove_target "$crash"
done
shopt -u nullglob

read -r -p "Remove downloaded models and the local search index (~/.cache/samma, ~/.cache/whisper, ~/Library/Application Support/whisper)? [y/N]: " wipe_models
if [[ "$wipe_models" =~ ^[Yy]$ ]]; then
  remove_target "$HOME/.cache/samma"
  remove_target "$HOME/.cache/whisper"
  remove_target "$HOME/Library/Application Support/whisper"
fi

ENV_FILE="$PROJECT_ROOT/.env"
if [[ -f "$ENV_FILE" ]]; then
  read -r -p "Remove the local environment file at $ENV_FILE? [y/N]: " wipe_env
  if [[ "$wipe_env" =~ ^[Yy]$ ]]; then
    echo "Removing $ENV_FILE"
    rm -f "$ENV_FILE"
  fi
fi

cat <<'EOF'
macOS keeps microphone, screen recording, and accessibility approvals even after files are removed.
Reset them if you want a truly fresh start:
  tccutil reset Microphone com.corvolabs.samma
  tccutil reset Accessibility com.corvolabs.samma
  tccutil reset ScreenCapture com.corvolabs.samma

Full uninstall complete. Reboot if you removed permissions, then reinstall or run npm scripts on a clean tree.
EOF

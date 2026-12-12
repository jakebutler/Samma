#!/usr/bin/env bash
# GitHub-hosted macOS runners only. The workflow always removes the keychain and files.
set -euo pipefail
umask 077
mode=$(node scripts/lib/macReleaseSigning.js mode)
cert="$RUNNER_TEMP/build_certificate.p12"
keychain="$RUNNER_TEMP/app-signing.keychain-db"
case "$mode" in
  developer-id)
    printf '%s' "$APPLE_CERTIFICATE_BASE64" | base64 --decode > "$cert"
    password=$APPLE_CERTIFICATE_PASSWORD
    printf '%s' "$APPLE_API_KEY_BASE64" | base64 --decode > "$RUNNER_TEMP/api_key.p8"
    echo "APPLE_API_KEY=$RUNNER_TEMP/api_key.p8" >> "$GITHUB_ENV"
    ;;
  self-signed)
    printf '%s' "$MAC_SELF_SIGNED_CERTIFICATE_BASE64" | base64 --decode > "$cert"
    password=$MAC_SELF_SIGNED_CERTIFICATE_PASSWORD
    ;;
  *) exit 1 ;;
esac
security create-keychain -p runner "$keychain"
security set-keychain-settings -lut 21600 "$keychain"
security unlock-keychain -p runner "$keychain"
security import "$cert" -P "$password" -T /usr/bin/codesign -t agg -f pkcs12 -k "$keychain"
security list-keychains -d user -s "$keychain"
security set-key-partition-list -S apple-tool:,apple: -s -k runner "$keychain" >/dev/null
if [[ "$mode" == self-signed ]]; then
  node scripts/lib/macReleaseSigning.js keychain "$keychain"
fi
echo "MAC_SIGNING_MODE=$mode" >> "$GITHUB_ENV"
echo "Using $mode macOS signing"

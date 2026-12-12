#!/usr/bin/env bash
# Owner-only, once per signing identity. No keychain or GitHub changes.
set -euo pipefail
umask 077
if [[ $# != 1 || $1 != /* ]]; then
  echo "Usage: $0 /absolute/path/to/new-directory-outside-checkout" >&2
  exit 2
fi
checkout=$(cd -P "$(dirname "$0")/.." && pwd -P)
# An exclusive mkdir also rejects existing symlinks and concurrent invocations.
mkdir "$1" || { echo "Refusing to reuse a directory or replace an identity." >&2; exit 1; }
cd -P "$1"
if [[ "$PWD" == "$checkout/"* ]] || git rev-parse --git-dir >/dev/null 2>&1; then
  echo "Refusing to create signing material inside a Git checkout." >&2
  rmdir "$PWD"
  exit 1
fi

cat > signing.cnf <<'CONFIG'
[ req ]
distinguished_name = req_distinguished_name
x509_extensions = codesign
prompt = no
[ req_distinguished_name ]
CN = Samma
[ codesign ]
extendedKeyUsage = critical,codeSigning
basicConstraints = critical,CA:false
keyUsage = critical,digitalSignature
CONFIG
/usr/bin/openssl req -x509 -newkey rsa:3072 -sha256 -days 3650 -nodes \
  -keyout signing.key -out signing.crt -config signing.cnf
/usr/bin/openssl rand -hex 32 | tr -d '\n' > password
/usr/bin/openssl pkcs12 -export -name Samma -inkey signing.key -in signing.crt \
  -out signing.p12 -passout file:password

fingerprint() {
  /usr/bin/openssl x509 -in signing.crt -noout -fingerprint "-$1" | cut -d= -f2 | tr -d ':'
}
echo "Paste into scripts/mac-release-signing.json:"
printf '{ "sha1": "%s", "sha256": "%s" }\n' "$(fingerprint sha1)" "$(fingerprint sha256)"
echo "Back up this directory securely. signing.key is unencrypted. To provision GitHub:"
printf 'base64 < %q | gh secret set MAC_SELF_SIGNED_CERTIFICATE_BASE64 --env mac-signing --repo jakebutler/Samma\n' "$PWD/signing.p12"
printf 'gh secret set MAC_SELF_SIGNED_CERTIFICATE_PASSWORD --env mac-signing --repo jakebutler/Samma < %q\n' "$PWD/password"

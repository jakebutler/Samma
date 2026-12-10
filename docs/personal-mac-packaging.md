# Personal macOS packaging

This path installs and updates Samma on one Mac without a paid Apple Developer
account. The build is signed with a self-signed certificate and is not
notarized. Gatekeeper rejects it until you allow this app. Nothing here changes
Gatekeeper for other apps.

## Why the same certificate

ShipIt accepts a new build only when it is signed with the same leaf
certificate as the installed app. The certificate's name is not enough. A new
certificate with the same name is rejected (OSStatus -67050). Keep the original
key and use it for every update.

An ad-hoc signature is a different identity. ShipIt will not move an ad-hoc
copy onto this certificate. Install the first personal build by hand.

## Create the identity once

`npm run package:personal-mac` does not create a keychain identity. If the
identity is missing, it prints the commands below and stops. Run them in
Terminal.

`openssl` asks you to choose a PKCS#12 password. `security import` asks for
that password. Do not put the password in the command or in the repo.

When the first build signs, macOS may ask to allow `codesign` to use the
private key. Choose Always Allow. That is the one-time authorization.

electron-builder's identity lookup only lists *trusted* codesigning certs, so
the deliberately untrusted Samma Personal leaf would otherwise be skipped.
`electron-builder.personal.js` installs a narrow findIdentity fallback for that
leaf SHA-1 so packaging still signs with it.

Back up `~/.samma/personal-signing.key` and `personal-signing.crt` outside this
repo. The key file is unencrypted. Losing it means the next certificate cannot
update an installed copy. The commands refuse to replace a key that is already
there.

```bash
# Create the persistent Samma Personal signing identity.
# Run this yourself. npm run package:personal-mac does not run it.
# It writes only under $HOME/.samma and imports that certificate into the login keychain.
# Do not add the certificate as a trusted root.
umask 077
mkdir -p "$HOME/.samma"
chmod 700 "$HOME/.samma"
if [ -e "$HOME/.samma/personal-signing.key" ] || [ -e "$HOME/.samma/personal-signing.crt" ]; then
  echo "Refusing to replace an existing Samma Personal key. Reuse it." >&2
  exit 1
fi
cat > "$HOME/.samma/personal-signing.cnf" <<'EOF'
[ req ]
distinguished_name = req_distinguished_name
x509_extensions = codesign
prompt = no
[ req_distinguished_name ]
CN = Samma Personal
[ codesign ]
extendedKeyUsage = critical,codeSigning
basicConstraints = critical,CA:false
keyUsage = critical,digitalSignature
EOF
chmod 600 "$HOME/.samma/personal-signing.cnf"
/usr/bin/openssl req -x509 -newkey rsa:3072 -sha256 -days 3650 -nodes \
  -keyout "$HOME/.samma/personal-signing.key" \
  -out "$HOME/.samma/personal-signing.crt" \
  -config "$HOME/.samma/personal-signing.cnf"
chmod 600 "$HOME/.samma/personal-signing.key" "$HOME/.samma/personal-signing.crt"
/usr/bin/openssl pkcs12 -export \
  -inkey "$HOME/.samma/personal-signing.key" \
  -in "$HOME/.samma/personal-signing.crt" \
  -out "$HOME/.samma/personal-signing.p12" \
  -name "Samma Personal"
chmod 600 "$HOME/.samma/personal-signing.p12"
security import "$HOME/.samma/personal-signing.p12" \
  -k "$HOME/Library/Keychains/login.keychain-db" \
  -f pkcs12 \
  -t agg \
  -T /usr/bin/codesign
```

If `security import` fails after the key and certificate already exist, do not
re-run the whole block (the guard refuses to replace them). Re-run only the
`security import` command against the existing `~/.samma/personal-signing.p12`.

The certificate is valid for about ten years. Replacing it, including after it
expires, starts a new series. Installed copies will not take that series as an
update.

## Record the leaf and package

```bash
npm run package:personal-mac -- --arch arm64 --record-leaf
```

The first run with `--record-leaf` writes
`~/.samma/personal-signing-leaf.sha256` and builds. Later runs reuse that
record. If the keychain certificate differs, packaging stops, including when
`--record-leaf` is passed again.

This Mac only needs `--arch arm64`. `--arch x64` builds the Intel slice.

The build keeps the repo's macOS entitlements, including the library-validation
exception, and hardened runtime. Nested frameworks, ShipIt, and the Mach-O
helpers registered by `scripts/afterPack.js` are signed with this same leaf.
Notarization stays off. The public `electron-builder.json` is not changed.

Output goes to `dist/personal-unnotarized/`:

- `Samma-<version>-<arch>-PERSONAL-UNNOTARIZED.dmg`
- `Samma-<version>-<arch>-PERSONAL-UNNOTARIZED.zip` and blockmaps
- `personal-unnotarized-<arch>-mac.yml`
- `PERSONAL-UNNOTARIZED.txt`

The feed file is labeled PERSONAL / UNNOTARIZED and names the leaf. If the
final signature check fails after packaging, the packager deletes the DMG,
zip, blockmaps, and feed files so they cannot be mistaken for a good install,
and keeps the `.app` for inspection.

Check a bundle again without rebuilding:

```bash
npm run package:personal-mac -- --verify /absolute/path/to/Samma.app
```

## Install, then Open Anyway

1. Open the DMG and copy Samma to Applications. If a copy signed ad-hoc is
   already there, replace it. Do not expect ShipIt to apply this identity as
   an update.
2. Try to open Samma. Gatekeeper rejects an unnotarized app.
3. Go to System Settings → Privacy & Security → Security.
4. If Open is shown, select it, then Open Anyway, and authenticate if prompted.
5. Apple shows that control for about an hour after the attempt. If it is
   gone, try to open the app again.

This allows this app. It does not turn Gatekeeper off.

A later manual replacement may need Open Anyway again. An update installed by
ShipIt is accepted only when the leaf matches.

## Updates

Package the next version with the same command. Do not create another
certificate. Install with ShipIt only if the running app was signed by this
same leaf. Otherwise replace the app by hand.

A personal build embeds `PERSONAL-UNNOTARIZED` and sets the updater channel to
`personal-unnotarized-arm64` or `personal-unnotarized-x64`. That requests
`personal-unnotarized-<arch>-mac.yml`, not the public `latest-<arch>-mac.yml`
Developer ID feed.

Upload the labeled DMG, ZIP, both blockmaps, and
`personal-unnotarized-<arch>-mac.yml` as _additional_ assets on the same
published Desktop `vX.Y.Z` release the public updater already selects. Keep
`latest-arm64-mac.yml` and `latest-x64-mac.yml` as the Developer ID feeds on
that release. Do not rename personal files to `latest-*-mac.yml`. Until those
personal assets are hosted, install later personal builds by replacing the app
from the DMG.

## Public stable publish

Do not upload these files as `latest-arm64-mac.yml` or `latest-x64-mac.yml`.

A public stable release still comes from the Developer ID workflow. Both architecture feeds
have to be present before that release is published. Personal packaging refuses to write
`latest-*-mac.yml` names into its output, and `scripts/stage-macos-update.cjs` only
accepts the exact Developer ID `Samma-<version>-<arch>` names, so personal files cannot
become the public feed. Personal assets may sit beside those feeds on the same GitHub
release; they do not replace them.

## What stays unchanged

No Apple Developer enrollment, no App Store submission, and no change to
Gatekeeper's policy for other apps. The public notarization setting and the
signed release workflow stay as they are.

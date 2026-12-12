# Public macOS release signing

Both macOS workflows use `scripts/setup-macos-signing.sh` on non-PR builds.
Pull requests build unsigned test copies without running the signing step.
Releases and signed CI builds require a complete set of credentials.

1. With all six Apple secrets, CI uses Developer ID and notarization. A failed
   import, signature or notarization stops the build. Some but not all six is
   an error, never a fallback: a self-signed build would stop updates for
   every Developer ID install.
2. With none of them, CI requires both `MAC_SELF_SIGNED_CERTIFICATE_BASE64` and
   `MAC_SELF_SIGNED_CERTIFICATE_PASSWORD`, plus the reviewed fingerprints in
   [mac-release-signing.json](../scripts/mac-release-signing.json).
   Placeholder pins deliberately block this mode. CI signs with the original
   **Samma** leaf and skips notarization.
3. Without a complete set, CI fails and lists the missing secret names.

The signing secrets belong to the `mac-signing` environment, which only
`main`, `develop` and `v*.*.*` tags may use, so a workflow run from any
other branch can't read them. Store the self-signed pair (and any Apple
secrets) there, not as repository secrets.

## Provision once

On a trusted Mac, choose a **new** directory outside any checkout. Its parent
must exist. Run from the repo root.

```sh
scripts/create-mac-release-identity.sh "$HOME/samma-release-signing"
```

The script creates a 3072-bit RSA code-signing leaf valid for 3,650 days,
its unencrypted private key, a password file and a password-protected PKCS#12.
Keep an encrypted offline backup of this directory with restricted access.
Anyone with the key can sign updates. Never commit these files, paste them
into logs or put them in the desktop environment file.

Copy only the two printed public fingerprints into the pin file. Independently
compare them with the original certificate before approving the change.
Run the two printed `gh secret set` commands to supply the base64 PKCS#12 and
its password from files. The script does not run those commands. Avoid pushes
or releases during provisioning. To restore a lost CI secret, use the original
backup. Generating a new certificate starts a different update series.

## What CI verifies

CI imports the PKCS#12 into a temporary keychain and checks the signing
identity and both fingerprints before building. SHA-1 selects the certificate
for codesign. SHA-256 authenticates the same leaf. Never trust it as a root.
The builder inherits hardened runtime, entitlements and the public artifact
names. The self-signed check verifies the deep, strict signature, the leaf
extracted from Samma and ShipIt, and their designated requirements. The release
job repeats verification on the app inside both the ZIP and the mounted DMG.
Developer ID releases retain the Apple team, stapler and Gatekeeper checks.

Public releases use `latest-arm64-mac.yml` and `latest-x64-mac.yml` in both
modes. [Personal builds](personal-mac-packaging.md) use a different certificate,
marker and feeds. Never substitute those files.

## Update continuity and migration

The Squirrel framework and ShipIt in Electron 43.8.3 use
`SecCodeCopyDesignatedRequirement` and `SecStaticCodeCheckValidityWithErrors`.
For a self-signed Samma install the requirement binds `com.corvolabs.samma`
to the exact leaf hash. To check two local builds, point these variables at
the old and new app bundles.

```sh
dr=$(codesign -d -r- "$old_app" 2>&1 | sed -n 's/^designated => //p')
test -n "$dr" && codesign --verify --deep --strict -R="$dr" "$new_app"
```

This checks signature compatibility. It does not test download, relaunch or
macOS privacy prompts. Keeping the [designated requirement](https://developer.apple.com/library/archive/technotes/tn2206/_index.html)
stable lets macOS recognize updates for privacy permissions. A first install
of a self-signed build needs [Open Anyway](https://support.apple.com/en-us/102445).

Plan a manual transition before expiry, after key loss or compromise, or
when adopting Developer ID. Even a replacement certificate named Samma has
a different leaf. ShipIt can reject the transition with OSStatus -67050.

1. Announce the change in advance and in the release notes. If the old key is
   safe, ship instructions in a final old-signed update. If compromised, stop
   using it immediately and direct users to a trusted download independently.
2. For a replacement self-signed release, provision a new identity and review
   both new pins. For Developer ID, provide `APPLE_CERTIFICATE_BASE64`,
   `APPLE_CERTIFICATE_PASSWORD`, `APPLE_API_KEY_BASE64`, `APPLE_API_KEY_ID`,
   `APPLE_API_ISSUER` and `APPLE_TEAM_ID` together. The complete set takes
   precedence immediately. Retire the self-signed CI secrets after cutover
   to prevent accidental fallback. Verify both architectures before publishing.
3. Have users quit Samma, download the new DMG from the official release,
   replace the copy in Applications and launch it. For another self-signed
   build, approve Open Anyway again. Re-grant Microphone, Accessibility and
   Screen Recording as prompted. Subsequent compatible updates resume on the
   same public feeds.

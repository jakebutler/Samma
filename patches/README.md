# EHBP cancellation

EHBP 0.2.5 rebuilds requests during encryption without preserving their abort
signal. The patch carries the signal through both request copies and checks it
before encryption and upload, so policy revocation cancels the actual network
request. Both CommonJS and ESM consumers are covered.

Tinfoil's attestation and encryption remain unchanged. Shared attestation can
finish for other callers; a cancelled caller cannot upload when it completes.
Remove this patch and the EHBP override when an upstream release preserves
cancellation, keeping `test/helpers/tinfoilCancellation.test.js` as verification.

Normal installs apply the patch in `postinstall`. Installs using
`--ignore-scripts` must run `npm run apply:patches` before testing or packaging.

# Stable app updates in a repository with helper releases

`electron-updater` 6.8.9's public GitHub provider trusts GitHub's latest release,
which can be a native helper release without desktop update metadata. The patch
selects published, non-prerelease semver tags from the public releases API,
selecting the highest stable version among up to 1000 releases and skipping helper tags. API failures and missing
architecture manifests fail the check without falling back to a different
channel. A stable release manifest must match its tag's stable version. Release
notes come from the selected app release even when it has fallen out of Atom.

The app uses electron-builder's packaged `app-update.yml` for the repository;
macOS still requests `latest-arm64-mac.yml` or `latest-x64-mac.yml` (Rosetta moves
to arm64). Both architecture manifests must be present before publishing the
app release. The runtime explicitly disables prereleases and downgrades after
setting the architecture channel, whose setter otherwise enables downgrades.

This adds unauthenticated GitHub API requests, subject to GitHub's public rate
limit. A rate-limit error is surfaced as a failed check, with no fallback.
`electron-updater` is pinned to the patched version. Revisit the patch and run
`test/helpers/updaterFeed.test.js` before upgrading it; remove the patch once
upstream provides equivalent stable app release selection and validation.

# Samma model registry

Samma desktop bundles the reviewed catalog in this folder and polls only [Samma’s publication branch](https://github.com/jakebutler/Samma/tree/model-registry-published). A signed catalog can update installed apps without an app release. Provider integrations and native engines still ship with the app. Include any necessary code in the same pull request (see [CONTRIBUTING.md](CONTRIBUTING.md)).

## Files

- `registry/cloud-providers.json`: reasoning models for the existing cloud providers.
- `registry/transcription-providers.json`: transcription models and their streaming flag.
- `registry/enterprise-providers.json`: suggested models for Bedrock, Azure and Vertex, independent of tenant deployments and policy.
- `registry/local-gguf.json`: local reasoning models and optional draft models.
- `registry/whisper.json` / `registry/parakeet.json`: local transcription models.
- `registry/legacy.json`: preserved compatibility data, not editable.
- `registry/trusted-publishers.json`: Hugging Face organisations allowed to supply files.
- `test/seed.json`: the catalog of the first app that read the registry, plus any provider added since (the floor every publication must keep).
- `../src/models/`: the copy the desktop app bundles, generated from this folder by `npm run model-registry:sync` at the repository root. The desktop checks fail when it differs.
- `compat/clients/<contract>/`: the catalog readers of released apps, which CI tests every catalog against.

## A model's lifecycle

| State | How | What the app does |
|---|---|---|
| Active | default | Listed and usable. |
| Legacy | `"legacy": true` | Still works. Hidden from pickers unless it is the user's current choice or, for a local model, still downloaded. Can be set and cleared. |
| Retired | `"retired": true`, optional `"replacement": "<id>"` | No longer works (the provider shut it down, or a file was withdrawn). Never listed. Selections move to the replacement, or the provider default, and the user is told. One way only. |

Models are never deleted: retire them. Old caches and apps learn what happened from the retired entry. `minAppVersion` hides a new model from apps too old to use it, and stays fixed once published.

Each provider names its `defaultModel`, which must be active and can change at any time. List order is display order only.

## Correcting a published model

Names, descriptions, lifecycle flags, defaults and order can change freely.

A downloadable file is located by its URL or Hugging Face revision and proven by its SHA-256. Change one at a time, so the other still vouches for the bytes:

- **Move a file** (for example, a repository is renamed) while keeping its `sha256`. Moves to Hugging Face must be pinned to a 40-character commit.
- **Fix a wrong `sha256`** while the file stays at the same pinned revision.
- **Changing both** means it is a different file: add it under a new model ID and retire the old one.

A file without a hash can be given one first, then moved. File name, folder, engine type, quantization and context length identify the artifact and cannot change.

Request settings (`tokenParam`, `supportsTemperature`, `supportsThinking`, `disableThinking`, `supportsVision`, `supportsTools`, `reasoningEffort`, `thinkingFloor`, `thinkingOff`) can change, but a wrong one breaks every request. CI lists such changes and fails until a maintainer checks them and adds the `capability-change` label. It must be someone other than the pull request's author. The label covers the commits it was added to: after a push, a reopen or another label change the check fails again until a maintainer removes the label and adds it back, so add it last.

## What CI checks

On every pull request that changes this folder (the `Model registry` workflow), without access to the signing key:

1. `npm test` and `npm run validate`: the catalog is valid, unknown fields are rejected, and every model the app bundles is still present.
2. `scripts/check-compat.cjs`: every released app's reader (plus this repository's own) accepts the catalog, keeps its bundled models, finds every default, and can read every entry not excluded by `minAppVersion`.
3. `scripts/check-previous.cjs`: the catalog is a valid next step from the live publication, and request-setting changes carry the `capability-change` label.
4. `scripts/check-artifacts.cjs`: every new or changed download exists at its source with the declared hash and size. GGUF files must start with the GGUF header, and Hugging Face files must come from a trusted publisher.
5. A publishing dry run (`REGISTRY_DRY_RUN=1 node scripts/publish.cjs`): the catalog is signed with a key made for that run, verified and committed to a local copy of the published branch. Nothing is pushed, so a change that would break publishing fails before it merges.

The desktop checks run on the same pull request: they prove the app's bundled copy equals this folder, then run the app's tests and this folder's tests together.

## How the app reads a publication

Apps read leniently: a field they do not know is dropped, an entry they cannot understand is skipped on its own (the bundled copy stands in if there is one), and the rest still applies. Provider endpoints and membership always come from the app. Each publication signs `testedClientContracts`, the readers CI ran it through. An app applies a publication only when its own reader is listed, otherwise it keeps its bundled catalog and last good cache.

When a change alters the reader (`lib/schema.cjs`, `lib/envelope.cjs` or `lib/registrySelection.js`), add the new reader under `compat/clients/` in the same pull request (see CONTRIBUTING.md). `npm run model-registry:verify` fails without it, so the pull request cannot merge.

## Publication and recovery

`Publish model registry` runs when a commit on `main` changes this folder, and never as part of an app release. It repeats the tests, the catalog validation and the reader and download checks in a job that has no key, waits for a reviewer in the protected `registry-publish` environment, then verifies the published branch, signs with Ed25519, and pushes to this repository's `model-registry-published` branch:

- `v2/manifest.json`: the current publication. `v2/history/<n>.json` keeps every version.
- `v2/schema.cjs`, `v2/envelope.cjs`, `v2/registrySelection.js`: the exact reader that published it.
- `v2/trusted-keys.json` records the public keys for inspection. The app trusts only keys bundled in the app.

A publication's source is the last commit that changed this folder, so an app merge neither republishes the catalog nor makes a waiting publication stale. A serialized, non-cancelling queue and a final "is this still the registry at the latest main?" check stop an older run from overwriting a newer publication. A commit that leaves the catalog, its reader, signer and the readers it is tested with as published (documentation, tests, a dependency update) still starts a run, which publishes nothing: apps are not sent a new version of the same data.

Samma starts at **version 18**. Only the exact inherited branch tip `c5b1b529d91c195055d55917fb3cc3d3de8df5c0` counts as unpublished. CI uses the shipping floor, and the publisher appends v18 without reading the inherited v7 as trusted data. Earlier files stay in Git for history. Every subsequent run verifies the current Samma signature and checks the branch for missing or rewritten history. Rollbacks can target only Samma versions.

The loader checks both cache files against the bundled keys before comparing versions. Even a higher upstream version cannot displace the bundle. With updates enabled, an unusable cache prompts an immediate refresh. A verified v18 replaces it even when the release already bundles v18. Ordinary rollback refusal and the 10,000-version step limit still apply.

An app release bundles the signed publication of the catalog at its commit (`npm run model-registry:pin-release`). A release cut while a registry change is merged but not yet published fails with a message to approve the waiting publication first.

To undo a bad publication quickly, run **Publish model registry** by hand (Actions → Publish model registry → Run workflow) with the version to restore. It republishes that version's data under a new number: models retired since stay retired, and models added since come back as legacy (hidden from new choices, still working for anyone already using them). A provider added since comes back with its models as legacy too. Then fix `main`, or its next publication will bring the bad data back. A model that must stop working for everyone (a broken file, a provider shutdown) is retired in a normal pull request instead.

A publication must keep testing every reader the last one was tested with. To stop serving a very old app, list its contract in `compat/dropped-clients.json` in a reviewed pull request.

## Keys

The two entries in `trusted-keys.json` are Ed25519 public keys in SPKI PEM format. Placeholder strings cannot verify signatures. CI dry runs use an ephemeral key. Real publication requires two distinct public keys and checks that the signing secret matches the key ID in `signing.json`.

1. Generate each pair separately with OpenSSL 3 in a fresh private directory **outside any checkout**. Run the commands once for the primary and again on offline storage for recovery. Only the public files should reach the checkout.

   ```sh
   umask 077
   openssl genpkey -algorithm ED25519 -out signing.pem
   openssl pkey -in signing.pem -pubout -out public.pem
   node -p 'JSON.stringify(require("node:fs").readFileSync("public.pem", "utf8"))'
   ```

2. Put each printed JSON string under its matching ID, `samma-primary` or `samma-recovery`, in `model-registry/trusted-keys.json`. Keep the final escaped newline. From the repository root run `npm run model-registry:sync` and `npm run model-registry:verify`. Commit the public file and generated `src/models/registryTrustedKeys.json` together.
3. Restrict the GitHub environment `registry-publish` to `main` and require reviewer approval. Set `REGISTRY_SIGNING_KEY` to the full primary `signing.pem` (PKCS#8 PEM). Keep the recovery private key offline. Register a separate write-enabled SSH deploy key on `jakebutler/Samma` and store its private half in `REGISTRY_PUBLISH_DEPLOY_KEY` in the same environment. Restrict publication branch writes to this deploy key and disallow force pushes and deletion.
4. After merge, approve **Publish model registry** on `main`, or dispatch it with `rollback_to` empty. Confirm `node scripts/sync-model-registry.mjs --status` from the repository root reports v18 and reader support before releasing.

For recovery, change `signing.json` to select `samma-recovery` in a reviewed change and supply its matching private key as `REGISTRY_SIGNING_KEY` before approving publication. A signer change publishes a new version even with unchanged data. Apps that already trust both keys accept the switch. Adding a new trust root or revoking a compromised key requires an app release. Retain the prior public key long enough to verify the current branch during the switch, then remove a compromised pin and ship the replacement. History signed by a removed key cannot be used for rollback.

This registry does not replace API inference routing, organisation policy catalogs, admin required-model choices, mobile catalogs or credential storage.

# Contributing to Sammā

Sammā is a fork of [OpenWhispr](https://github.com/OpenWhispr/openwhispr).
See [NOTICE](NOTICE) for attribution and [third-party notices](THIRD_PARTY_NOTICES.md)
for the terms covering bundled assets and dependencies.

For a bug or feature request, search [existing issues](https://github.com/jakebutler/Samma/issues)
and use the matching template. Include the app version, macOS version, processor,
steps to reproduce and what you expected. For audio problems, include the selected
engine and model. Share only relevant, redacted [debug logs](DEBUG.md).

Report possible vulnerabilities privately through [SECURITY.md](SECURITY.md).

## Set up a development checkout

Fork the repository, clone your fork and create a branch from `main`. Install
Xcode Command Line Tools on macOS. The Apple silicon Core ML helper uses Swift 6.
From the repository root, use Node.js 24 as pinned in [.nvmrc](.nvmrc).

```sh
nvm install
nvm use
npm ci
npm run dev
```

If you don't use nvm, install Node 24 directly and skip the two nvm commands.
The development script starts Vite and Electron. The first run needs network
access for the helper downloads. If the Electron binary is missing, see the
[install fallback](README.md#build-from-source).
For optional provider setup, see the [public build dependency audit](docs/upstream-dependencies.md).

Use **Node 24** for any change to `package-lock.json`. Keep the lockfile in place
for `npm ci`. For intentional dependency changes, run `npm install` under Node 24,
review the lockfile diff and commit it with the manifest change.

## Find the code

| Path | Responsibility |
| --- | --- |
| [main.js](main.js) and [preload.js](preload.js) | Electron startup and the bridge exposed to renderers |
| [src/helpers/](src/helpers/) | Main-process IPC, SQLite, recording, models and sync |
| [src/components/](src/components/), [src/hooks/](src/hooks/) and [src/stores/](src/stores/) | React UI, behavior and application state |
| [src/services/](src/services/) | Provider integrations and application services |
| [resources/](resources/) and [scripts/](scripts/) | Native helpers, SQL migrations, downloads and packaging |
| [model-registry/](model-registry/) | Model catalog with its own [editing instructions](model-registry/CONTRIBUTING.md) |
| [test/](test/) | Node test suites |

## Make a focused change

- The interface is **English only**. Put new UI strings in
  [src/locales/en/translation.json](src/locales/en/translation.json) and use
  the existing translation helpers. Never add other locale files.
- CodeQL can flag SHA-256 or HMAC applied to values that look like secrets.
  For opaque identifiers, generate independent random tokens with
  `crypto.randomUUID()` or `crypto.randomBytes()`. Never derive an identifier
  from an API key, password or session token.
- Add a regression test for a bug fix. Update the docs if setup or behavior changes.

## Check your work

Run these from the repository root before submitting.

```sh
npm run quality-check
npm run i18n:check
npm test
```

The quality check verifies the model registry, runs ESLint and Prettier checks,
and type-checks the renderer. For a quick iteration, run a single JavaScript
test with `node --test test/sync/transport/http.test.js`. For a test that imports
TypeScript, use `node --import tsx --test <file>` with the test path in place of
`<file>`. Database tests can skip if the native SQLite module was built for
Electron. Check the skip count before reporting coverage.

## Open a pull request

Target `jakebutler/Samma` on `main`. Fill in the [PR template](.github/pull_request_template.md).
Link the issue, explain the user-visible problem and keep the diff to one concern.
Include the commands and results, any skipped checks and manual verification
steps. For UI changes, add screenshots or a short recording. Remove personal
data, credentials and private URLs from examples, logs and attachments.

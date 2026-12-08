# Working on Samma

Samma is a local-first Electron app for macOS. Its target machine is a 16 GB M1 MacBook Pro. The fork lives at `jakebutler/gransper`. Use that repository for Samma issues and PRs. Product scope, open hardware checks and the icon brief are in [HANDOFF.md](HANDOFF.md).

## Start a task

- Check the branch, worktree status and base revision. For a takeover, fetch `origin` and compare the handoff to the current code, open PRs and check results. The hardware build checkout may carry an older Electron bundle even when its Git revision matches.
- Identify the user-visible outcome, the affected files and the evidence needed to call it done.
- Search the [technical reference](docs/technical-reference.md) for the relevant subsystem, then confirm details in source. The reference includes inherited upstream features. Use the fork's package scripts and workflows for current commands.

## Choose a development model

Run `node scripts/agents/route.cjs --list` to see the task types and expected deliverables. Look up a single task with e.g. `node scripts/agents/route.cjs review`. Use the returned provider, model and effort in the host's model selector when starting the task. This lookup runs offline.

[The route table](scripts/agents/routes.json) holds the owner's assignments. An empty assignment exits the single-task lookup with status 1. If a route is empty or the specified model is unavailable, ask the owner for the selection before starting that model's work. An explicit assignment in the current task takes precedence. The desktop app has its own [model registry](model-registry/).

## Work in the right layer

| When changing                                    | Inspect together                                                                                                                                                                                      |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Desktop IPC or permissions                       | `main.js`, `src/helpers/ipcHandlers.js`, `preload.js`, the renderer caller and its types                                                                                                              |
| Dictation or paste                               | `src/helpers/clipboard.js`, `resources/macos-fast-paste.swift` and the [M1 insertion matrix](docs/insertion-verification.md)                                                                          |
| Meeting detection, reports or BYOK transcription | The relevant helpers in `src/helpers/`, renderer settings and focused tests under `test/`. Keep external transcription opt-in.                                                                        |
| UI or assets                                     | Follow the localization and packaging conventions under “Development Guidelines” in the technical reference. Import UI assets so packaged builds can resolve them.                                    |
| Branding, identity or storage                    | Preserve whisper.cpp names, working upstream download and registry endpoints, MIT attribution, legacy aliases and profile/cache migration. Confirm the installed bundle ID before permission testing. |

## Verify and hand off

Use Node 24 from `.nvmrc`. From a space-free checkout, `npm ci` installs dependencies for the dev app. `npm run dev` starts the renderer and Electron. The scripts in [package.json](package.json) and the [desktop workflow](.github/workflows/build-and-notarize.yml) define the automated checks.

For a focused JS test, run e.g. `node --import tsx --test test/helpers/clipboardRestore.test.js`. Match broader checks to the change: `npm run quality-check` for registry sync, formatting/lint and types, `npm run i18n:check` for translations, and `npm test` for the desktop suite. CI runs the suite in four shards.

Report the revision, changed behavior, checks actually run and outstanding evidence. For packaging, report arm64 and x64 results individually. For live M1 work, record the app, field, observed result and relevant log verdict. The owner supplies macOS consent, BYOK credentials in Settings and real call audio for the prescribed live checks.

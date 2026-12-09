# Working on Samma

Samma is a local-first Electron app for macOS. Its target machine is a 16 GB M1 MacBook Pro. The fork lives at `jakebutler/Samma`. Use that repository for Samma issues and PRs. Product scope, open hardware checks and the icon brief are in [HANDOFF.md](HANDOFF.md).

## Start a task

- Check the branch, worktree status and base revision. For a takeover, fetch `origin` and compare the handoff to the current code, open PRs and check results. The hardware build checkout may carry an older Electron bundle even when its Git revision matches.
- Identify the user-visible outcome, the affected files and the evidence needed to call it done.
- Search the [technical reference](docs/technical-reference.md) for the relevant subsystem, then confirm details in source. The reference includes inherited upstream features. Use the fork's package scripts and workflows for current commands.

## Choose a development model

Choose the scenario by the **primary agent running the task**. Keep that scenario through review. An explicit owner assignment for the current task takes precedence. These routes govern development work. The desktop app reads its own [model registry](model-registry/).

### Temporary Cursor / Grok Build primary

While ChatGPT Codex quota is exhausted, treat **Cursor** (`providerInstanceId: "cursor"`) as the active primary. Prefer **Grok 4.7** on the Cursor subscription for plan, implement, and specialist work. Keep independent review off Grok.

- Active override: [scripts/agents/routes.override.json](scripts/agents/routes.override.json) (`activePrimary: "cursor"`, avoids `codex`).
- Lookup: `node scripts/agents/route.cjs --active` and `node scripts/agents/route.cjs cursor implement bounded`.
- Remove or empty that override file once Codex is usable again (about Dec 10, 2026 11:47 AM local). Baseline Codex and Claude routes stay in [routes.json](scripts/agents/routes.json).
- Unsafe on Cursor alone: independent review of Cursor/Grok-authored changes. Use `cursor review primary` → owner's Claude Code (`claudeAgent` / Opus 5.5 High). If that reviewer cannot run, use `cursor review fallback` (Claude Opus via Cursor), never Grok reviewing Grok. Record why the primary reviewer was skipped.

| Task                               | Cursor primary (temporary)                                                                                          | Codex primary                                                                                                                                       | Claude Code primary                                                                                                               |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Plan                               | Grok 4.7 High via Cursor                                                                                            | Astra 6.2 High                                                                                                                                      | Fable 5.2 High                                                                                                                    |
| Implement                          | Grok 4.7 High for bounded changes. Grok 4.7 Extra High for complex changes.                                         | GPT 6.1 Sol High for bounded changes. Astra 6.2 High for complex changes.                                                                           | Opus 5.5 Medium for bounded changes, Opus 5.5 High for complex changes, Fable 5.2 High for architectural work.                    |
| Review                             | Opus 5.5 High via Claude Code. Claude Opus via Cursor if that reviewer cannot run. Never Grok-on-Grok.              | Opus 5.5 High using the owner's Claude Code subscription through T3. Astra 6.2 High is the fallback if that reviewer cannot run.                    | Astra 6.2 High through Codex (override remaps this to Cursor Astra while Codex is unavailable).                                   |
| Specialist, including verification | Grok 4.7 High / Extra High. Visual work also uses Grok 4.7 Extra High while Terra is unavailable without Codex.     | GPT 6.1 Sol High for focused reproduction or tests. Astra 6.2 High for cross-layer diagnosis. Terra 6.1 Extra High for visual or computer-use work. | Opus 5.5 Medium for bounded tasks, Opus 5.5 High for complex tasks, Fable 5.2 High for architectural or open-ended investigation. |

A change is **bounded** when the path and expected result are known. Use **complex** when the result depends on multiple layers, such as Swift paste events, Electron IPC and clipboard restoration. Use **architectural** on the Claude-primary path when deciding a cross-cutting contract or weighing competing designs. For mixed visual and code work, choose by the evidence the specialist must produce. Reassess complexity when new evidence changes the scope.

### Run a route

Use the offline lookup to get the exact provider instance, model ID and effort option. Run it with just the scenario and role to see the available variants. `verify` is an alias for `specialist`. With an active override, a role-only lookup prints the active primary first.

```sh
node scripts/agents/route.cjs --list
node scripts/agents/route.cjs --active
node scripts/agents/route.cjs cursor implement bounded
node scripts/agents/route.cjs cursor review primary
node scripts/agents/route.cjs codex implement bounded
node scripts/agents/route.cjs claude specialist architectural
```

Set `SAMMA_AGENT_ROUTES_NO_OVERRIDE=1` to read the baseline table without [routes.override.json](scripts/agents/routes.override.json).

For a primary session, select the returned model and effort in the host. When work is delegated:

- Use T3's `delegate_task` with the printed JSON object as `target` whenever the child needs a different provider, model or effort. Check T3's provider capabilities before the first delegate. Use `role: "implementation"` for a code change, `"review"` for review, or `"test"`, `"research"` or `"design"` as appropriate for a specialist. A native child may inherit settings when they exactly match the route.
- For Cursor-primary or Codex-primary review, use T3's Claude Code instance authenticated with the owner's subscription. Keep the exact model IDs in the [route table](scripts/agents/routes.json), including the 6.1 Sol pin on the Codex path.

Give the reviewer the checkout, base and head, acceptance criteria and tests already run. Request a read-only review with findings tied to files and reproduction steps. The owner authorizes one fallback: if the Opus review cannot run, record the reason and use the scenario's review fallback. If another assigned model is unavailable, report the unavailable route and ask the owner before switching. A routing lookup alone does not establish that a review ran.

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

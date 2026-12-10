# OpenWhispr references still in Samma

Inventory at `8b4ce2592` (2026-12-10). Tests, `CLAUDE.md`, `CHANGELOG.md` history and
`package-lock.json` are left out. "Site" means the planned Samma site on GitHub Pages.

## A. Replace with our own static content (the site can host all of it)

| What | Where | Replace with |
| --- | --- | --- |
| Terms of Service link at sign-in | `src/components/onboarding/OnboardingShell.tsx:381` | Site `/terms` |
| Privacy Policy link at sign-in | `src/components/onboarding/OnboardingShell.tsx:390` | Site `/privacy` |
| Help center origin (`DOCS_ORIGIN`) | `src/helpers/productHelpFallback.js:3`; used by `src/lib/support.ts:5`, `src/components/integrations/IntegrationsNav.tsx:13`, `scripts/help-eval.js:65` | Site `/docs` |
| Help articles the app deep-links to (`DOCS_ORIGIN` + path) | `src/config/productHelpTopics.json`: `/guides/local-models`, `/help/agent/chat-agent`, `/help/customise/choose-your-microphone`, `/help/dictation/hold-or-tap`, `/help/dictation/hotkeys`, `/help/dictation/languages`, `/help/fix/microphone-not-working`, `/help/meetings/connect-google-calendar`, `/help/meetings/record-a-meeting`, `/help/notes/sync-across-devices` | Same paths under the site's docs, so only the origin changes |
| API docs link | `src/components/IntegrationsView.tsx:32` (`/api/overview`) | Site docs page, or hide (see B) |
| CLI install docs link | `src/components/integrations/CliPane.tsx:11` (`/cli/install`) | Site docs page |
| MCP docs link | `src/components/integrations/McpPane.tsx:13` (`/integrations/mcp`), `docs/product-help.md:11` (`/mcp`) | Site docs page, or hide (see B) |
| Contributing guide | `README.md:72`, `.github/CONTRIBUTING.md:8`, `:32` | Site `/docs/contributing` or the repo file alone |
| Issue-template links | `.github/ISSUE_TEMPLATE/config.yml:4` (docs), `:7` (security advisories on the upstream repo) | Site docs; `github.com/jakebutler/Samma/security/advisories/new` |
| Support email `support@openwhispr.com` | `src/lib/support.ts:4`; `src/locales/en/translation.json:547`, `:5652`, `:5658`–`:5660` | Our own address, or GitHub Issues |
| Security email `security@openwhispr.com` | `SECURITY.md:15`, `:59`; `.github/CONTRIBUTING.md:28` | Our own address or GitHub private advisories |
| Repo link (`GITHUB_REPO_URL`, feedback and About) | `src/lib/support.ts:7` | `github.com/jakebutler/Samma` |
| App menu → Learn More | `src/helpers/menuManager.js:113` | Site home |
| Discord invite (OpenWhispr's server) | `src/lib/support.ts:6` | Our own community link, or remove |
| "DNS isn't resolving openwhispr.com" | `src/locales/en/translation.json:669` | Name our own host once there is one |
| NixOS flake snippet (`github:OpenWhispr/openwhispr`, `programs.openwhispr`) | `src/components/ui/NixOsPasteInfo.tsx:20`–`:24`, `:108`; `src/locales/en/translation.json:2959` | Our flake if we ship one, else remove the card |
| Download links | `CHANGELOG.md:1628`, `:1634` (history) | Leave, or point at the site's download page |
| GitHub repo "Website" field | repo settings (`homepageUrl` is `https://openwhispr.com`) | Site URL |

## B. Hosted services (a static site cannot replace these)

These point at OpenWhispr's production backend. Each needs our own service, or the
feature hidden in this fork.

| Service | Where | Notes |
| --- | --- | --- |
| Account sign-in (`auth.openwhispr.com`) | `src/lib/auth.ts:30`, `main.js:806`, `src/helpers/ipcHandlers.js:8851`, `src/helpers/sessionHeaders.js:2`, `.env.example:2`, `.github/workflows/build-and-notarize.yml:245`, `release.yml:216` | Default when `VITE_AUTH_URL` is unset. Signing in creates an OpenWhispr account under OpenWhispr's terms, so our Terms/Privacy cannot cover it |
| Session cookie and deep link names (`openwhispr.session_token`, `openwhispr://auth`) | `main.js:812`–`:813` | Tied to that auth server |
| Desktop OAuth callback (`openwhispr.com/auth/desktop-callback`, `www.openwhispr.com`) | `src/lib/auth.ts:238`, `src/helpers/oauthLoopbackFlow.js:6`, `src/helpers/oauthDeepLinkGuard.js:4` | Part of account sign-in |
| Password reset page | `src/lib/auth.ts:309` | Part of account sign-in |
| Admin console (`admin.openwhispr.com`) | `src/lib/auth.ts:363` | Workspace admin |
| Cloud API (`api.openwhispr.com`) | `src/helpers/sessionHeaders.js:3`, `docs/network-allowlist.md:176` | `SAMMA_API_URL` defaults to empty (`src/config/constants.ts:178`), so cloud features are off unless a build sets it |
| Shared-note viewer (`notes.openwhispr.com`) | `src/components/notes/shareNoteRules.ts:3` | Share links |
| Hosted MCP server (`mcp.openwhispr.com/mcp`) | `src/components/integrations/McpPane.tsx:12` | |
| Orukeet streaming STT (`orukeet.openwhispr.com`) | `src/helpers/orukeetProtocol.js:3`, `docs/orukeet-streaming.md:20`, `docs/orukeet-streaming-language.md:85` | Cloud dictation |
| Slack OAuth relay (`openwhispr.com/auth/slack/callback`) | `src/helpers/connectors/slackAuth.js:20` | A static page can do this relay (it forwards the query to the loopback port in `state`), but it needs our own Slack app registered with that URL |
| Linear OAuth relay (`openwhispr.com/auth/linear/callback`) | `src/helpers/connectors/linearAuth.js:33` | Same, with our own Linear app |

## C. Upstream build and runtime dependencies (keep, or mirror later)

| What | Where |
| --- | --- |
| Signed model-registry publication read at runtime | `src/helpers/registryLoader.js:9`, `model-registry/lib/published.cjs:5`, `scripts/sync-model-registry.mjs:24`, `:26`, `model-registry/scripts/publish.cjs:111`, `.github/workflows/model-registry-publish.yml:98`, `:133`, `:138` |
| whisper.cpp binaries and GPU packs (`OpenWhispr/whisper.cpp` releases) | `scripts/download-whisper-cpp.js:19`, `src/helpers/whisperCudaManager.js:43`, `src/helpers/whisperVulkanManager.js:44` |
| Helper binaries from upstream releases | `scripts/download-meeting-aec-helper.js:20`, `scripts/download-text-monitor.js:19` |
| Licensed brand fonts (private upstream repo; skipped without access) | `scripts/download-brand-fonts.js:15`, `src/assets/fonts/yowza/README.md` |

## D. Legacy identifiers to keep

They let the app find or clean up data from older installs: `scripts/complete-uninstall.sh`,
`src/helpers/userDataMigration.js`, `src/stores/legacyPersistedValues.ts`,
`src/helpers/modelDirUtils.js:128`–`:129`, the Linux autostart file name `open-whispr.desktop`,
the `model-registry/compat/clients/*` schemas, and `*.openwhispr.test` hosts in test fixtures.

## E. Attribution

- `README.md:94` credits OpenWhispr as the project Samma is forked from. Keep it.
- `LICENSE` now reads "Copyright (c) 2024 Samma Team". Upstream's line was
  "Copyright (c) 2024 OpenWhispr Team". The MIT licence requires keeping the original
  copyright notice, so restore it and add ours beside it before promoting the fork.

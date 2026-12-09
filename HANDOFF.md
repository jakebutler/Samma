# HANDOFF — Samma v1, WIP notes for resuming work (Codex handoff, 2026-12-07)

**Repo:** `jakebutler/Samma` · **main at handoff:** `0b17133ba` (everything below is merged into it)
**Prepared by:** Obvious agent thread, handing off at the owner's request. All prior commits are attributed to **Jake Butler <butler.jake@gmail.com>** — keep that attribution policy for new commits.

## Project snapshot

**Samma** (formerly Gransper; a hard fork of OpenWhispr) is a macOS-only, Apple-Silicon-first app for meeting transcription + typed reports, system-wide dictation, and narrated tutorials that export as Markdown. Local-first: sherpa-onnx + quantized Parakeet for meetings, whisper.cpp or Parakeet for dictation, local Qwen llama-server for reports; cloud STT (AssemblyAI primary, ElevenLabs Scribe secondary) is BYOK opt-in only. Target hardware: 2020 M1 MacBook Pro 16 GB. Stack: Electron 43 / React / TypeScript / Bun. Source-of-truth decisions live in the owner's workspace (spec, audit, brand direction) — the essentials are inlined below.

**Merged state:** Phases 0–4 are implemented and merged (PRs #1–#18). The full Samma rebrand landed as PR #19 (`3a3f3866d`). The dead-cloud cleanup (audit §6 class-e removals: OAuth, session headers, allowlist, self-hosted ASR example, rebrand migrations/aliases) landed as PR #20 (`0b17133ba`). **One CI caveat on #20:** the x64 macOS build check was *waived, not green* — 7 consecutive cancellations at zero steps were GitHub hosted-runner capacity failures; arm64's full 30-step build passed on the identical workflow on the same head, and x64 passed on the near-identical config in #19. If you touch build scripts, re-verify both macOS targets when runner capacity recovers.

## Hard rules — rename safeguards (from the branding audit, do not violate)

- **Never mechanically rename** `whisper` references: all 4,215 are whisper.cpp-engine references and must stay.
- Keep functional upstream endpoints exactly as-is: `OpenWhispr/whisper.cpp` (download script), `OpenWhispr/model-registry.git` (registry workflow). A prior over-rename to nonexistent `Samma/…` URLs was caught and reverted — don't repeat it.
- Keep MIT license attribution and the LICENSE file.
- Changing any of these orphans user data or triggers macOS permission re-prompts — only with an explicit migration + legacy alias: the userData/Application Support directory (`Gransper-development` / `OpenWhispr`), model-cache roots (`~/.cache/openwhispr/`), saved `openwhispr` mode values, Gransper action keys, or the bundle identifier.
- Changing the pasteboard contract means changing both the JS and Swift sides together.

## Pending work (in priority order)

### 1. S icon artwork

G→S glass swap is in the branding PR (`src/assets/icon.png`, `samma.icon`, `icon.icns`). Spot-check Dock + tray @16px. Spec reminder:

- Single continuous **off-white glossy S-stroke** (`#F5F3EE`), drawn as one liquid stroke on a **matte charcoal rounded square** (`#1C1F24`) with **deep ink navy** background depth (`#10233A`).
- The blue-to-teal accent lives **inside** the glyph as a gradient flowing along its length: flow blue `#2E7DD1` → flow teal `#2FC1B2`.
- Stroke terminals curl toward each other as if about to close an unseen circle (abstract dharma-wheel nod — no spokes, no wheel, not a religious symbol).
- Materials: glossy, dimensional, specular highlights and beveled depth matching the approved G icon treatment (`gransper app icon G wavy crossbar` in the owner's asset library is the material reference).
- Must read as sculpture at 512 px and as a clean glossy S at 16 px tray size.

### 2. M1 live verification — Stages 1–5 (blocked on one human click, then executable)

Stage 0 (merges) is done. The plan below is the approved sequence; **Stage 1 needs the owner to grant Accessibility permission to the dev build first** (System Settings → Privacy & Security → Accessibility → add the dev bundle at `~/GransperBuild/node_modules/electron/dist/Gransper.app`, then restart the dev app). The permission-guide card shown on first use is itself a test item — verify its copy.

**Setup (once):** in `~/GransperBuild` (space-free path, required for `better-sqlite3` native builds): `npm install`, `npm run compile:native`, `npm run dev`. Vite on `http://127.0.0.1:5183/`; OAuth bridge 5199; CLI bridge 8200; llama-server 8221; parakeet-ws 6006. Debug logging is already enabled via `OPENWHISPR_LOG_LEVEL=debug` in `~/Library/Application Support/Gransper-development/.env`; per-run logs land in `.../Gransper-development/logs/debug-*.log`. **Every Stage 4 row reads one line from this log.** Adopt the clipboard-canary habit: copy a known string (e.g. `clipboard-canary`) before each test; confirm it survived after.

**Stage 2 — meeting detection (needs real calls, ~30 min):**
1. Meet in Chrome, calendar-armed: event with meet.google.com link arms [start−5m, end+10m] → prompt names the tab → accept → recording captures remote voice via system tap.
2. Decline path: no recording, no residue.
3. Zoom web client: same three-signal path.
4. Zoom desktop: process detection + auto-start still fire post-trim.
5. **YouTube false positive** (spec-required): armed Meet tab playing YouTube → prompt names the tab, no recording starts.
6. Manual hotkey with no calendar event; verify transcription.
7. System-audio consent: first-run prompt fires; denied consent must surface the silent-buffer flag, not look like a quiet call.
8. M1 memory baseline in Activity Monitor during a browser-meeting recording (Phase 0 envelope check, still outstanding).

**Stage 3 — typed reports (piggyback on Stage 2 calls):** report auto-generates + note mirrors under `meetings/`; report-type chip replaceable in place; no-model path leaves report unwritten (log-only) but note still mirrors; "Sales demo" calendar event → sales/prospect report; untitled manual recording → general.

**Stage 4 — insertion matrix:** run `docs/insertion-verification.md` rows 1–8 **in order, password field last**. Two watch items the matrix exists to observe: Chrome multiline (known-flaky — record each verdict, don't fix mid-matrix) and Safari (drops here would justify adding it to `typedBrowsers`). Each row: dictate a sentence, confirm text landed exactly once, check the log line `Fast paste finished { method, verdict }` (expect `typed`/`PASTE_TYPED` for Chrome short, `cgevent` elsewhere), confirm the canary survived. Password field: suppressed — no insert, no log line, one-per-launch card explains, canary still on clipboard.

**Stage 5 — latency feel (~15 min):** dictate same passages with whisper chunked preview vs Parakeet online; note how each feels. This decides the dictation-engine default — the one open Phase 2 design decision.

**Record as you go:** app + field, method logged, verdict, insert correct Y/N, clipboard restored Y/N, latency feel, drops/duplicates. All passing except the two watch items = Phases 0–2 verified end to end.

### 3. Phase 4d live verification (needs owner inputs)

- Owner re-saves AssemblyAI + ElevenLabs BYOK keys in app settings, then runs the premium-provider smoke tests (key-gated picker, per-segment provenance badges, usage meters — all implemented and unit-tested in PRs #14–#15, never exercised against live APIs).
- Owner supplies a real sales-call recording for the AssemblyAI vs Scribe diarization comparison (the spec's head-to-head test).

## Known non-issues (don't chase these)

- **Serial full-suite test contention:** local full-suite runs can show ~24 timeout-shaped failures across ~13 of 1,142 files; every one passed in isolation, two confirmed against a clean `origin/main` control. The CI four-shard matrix is the real gate; diagnose only failures in files you touched.
- **Dev-run warnings (all benign):** brand-font release 403 → bundled-font fallback (no access to `OpenWhispr/brand-assets` release); `Managed policy reader unavailable` (expected on a personal Mac, repeats often); Chromium `trust_store_mac` certificate-parse error; `[MODULE_TYPELESS_PACKAGE_JSON]` warning for `sourceFidelity.js`.
- **macOS hosted-runner capacity:** macOS build jobs can queue ~15 min and cancel at **zero steps** (annotated as capacity). Remedy: `gh run rerun <run-id> --failed`, check back in 30–40 min; capacity historically recovers within ~90 min. A `Desktop CI` FAILURE immediately after a cancelled build is the cascade, not a real failure.
- llama-server idle-stops after 5 min to free VRAM; it re-spawns on demand.

## Resume checklist

1. Grant Accessibility permission to the dev bundle (owner, one click) → Stage 1 complete.
2. Run Stages 2–5 per above, recording as you go.
3. Phase 4d smoke tests once keys are re-saved; diarization comparison once a recording exists.
4. Design + export the S icon per the spec; wire it into build assets (icon references were rebranded to "Gransper" identity in the dev bundle — check `scripts/rename-dev-bundle.js` and `src/assets/iconTemplate@3x.png` when swapping).
5. If build scripts are touched, re-verify both macOS build targets in CI (see caveat on PR #20).
6. Anything ambiguous about *why* the code looks the way it does: the rename audit and build spec live in the owner's workspace — ask before diverging.

<p align="center">
  <img src="docs/assets/samma-icon.png" alt="" width="104" />
</p>

# Sammā

Sammā is a local-first dictation and notes app for macOS, forked from
[OpenWhispr](https://github.com/OpenWhispr/openwhispr). Press a hotkey, speak,
and Sammā pastes the transcript at your cursor. You can also transcribe meetings
and audio files, turn notes into reports, and export narrated walkthroughs as
Markdown with screenshots.

![Local dictation from hotkey to microphone, on-device transcription and paste](docs/assets/readme-local-first.svg)

## Install on macOS

Look for a **Samma desktop release** on [GitHub Releases](https://github.com/jakebutler/Samma/releases).
Choose the `arm64.dmg` file for Apple silicon or `x64.dmg` for Intel. Open the
disk image, drag Samma into Applications and launch it. If you see only helper
binaries, [build from source](#build-from-source) until a desktop release is available.

**First launch.** Samma v2.0 is self-signed and has no Apple notarization.
If macOS blocks the app because it cannot verify the developer, confirm you
downloaded it from the official release above. Then go to **System Settings →
Privacy & Security**, click **Open Anyway** for Samma and confirm.

Allow **Microphone** access to dictate and **Accessibility** access to paste into
other apps. Meeting capture may also request system audio access. Get permission
from participants before recording. Microphone, Accessibility and Screen
Recording permissions normally carry over across updates signed with the same
certificate.

The [release workflow](.github/workflows/release.yml) targets macOS. The source
includes Windows and Linux code, but this fork has no release builds for those
platforms.

## Choose where your data goes

- **On your Mac.** Download a speech model for whisper.cpp, NVIDIA Parakeet or
  Cohere Transcribe. Local dictation needs no account or API key. You can also
  run text cleanup locally with llama.cpp. To keep recordings and text on your
  Mac, leave OpenAI fallback and sync off and choose local models for each
  feature you use.
- **With your own API keys.** In Settings, choose a provider such as OpenAI,
  AssemblyAI or ElevenLabs for transcription. The provider receives the audio.
  Cloud cleanup and chat can send text to a separate provider. Your providers'
  pricing and retention policies apply.

## Sync between Macs

Sync is optional and separate from speech processing. **Settings → Sync** can
sync private notes and folders (including note text and saved summaries), person
names and invite-contact links, and transcript person ids. Recordings, API keys,
most settings, and **voice samples used for speaker matching** stay out of sync
by default. Voice sample sync requires library policy `syncVoiceSamples` to be
exactly `true` (a missing key means off). Samma Cloud keeps sample sync off
until those samples are end-to-end encrypted.

- [Use your own Supabase project](docs/self-hosting-sync.md). Sammā creates it
  in your account. Pair another Mac with a short-lived link.
- **Samma Cloud** uses an email code and is available only in builds configured
  for a working Cloud backend that accepts enrollment.

Neither option offers end-to-end encryption for note content. Administrators of
the project hosting the library can read its contents. Meeting speaker identity
(people ≠ invite contacts) is documented on the
[site](https://jakebutler.github.io/Samma/docs/help/meetings/speaker-identity/)
and in [CHANGELOG.md](CHANGELOG.md) for 2.1.0.

## Build from source

On macOS, install Git, Xcode Command Line Tools and Node.js 24 (pinned in
[.nvmrc](.nvmrc)). Use a Swift 6 toolchain for the Apple silicon Core ML helper.
With nvm installed, run the following in Terminal.

```sh
git clone https://github.com/jakebutler/Samma.git
cd Samma
nvm install
nvm use
npm ci
npm run dev
```

The first run compiles native helpers and downloads binaries and model files.
The licensed Yowza fonts are private. Without access, the app uses bundled
Onest and Noto Sans fonts.
See the [public build dependency audit](docs/upstream-dependencies.md) for
optional integrations and release requirements.

If Electron's platform binary is missing after `npm ci`, make sure
`ELECTRON_SKIP_BINARY_DOWNLOAD` is unset, then run these commands.

```sh
node node_modules/electron/install.js
npm run dev
```

For an unsigned, unpacked local build in `dist/`, run `npm run pack`. The
[packaging configuration](electron-builder.json) includes the root `.env`
if present. Keep secrets out of it.

## Contribute

See the [contributing guide](CONTRIBUTING.md) for development checks and
[security policy](SECURITY.md) for private reporting. For diagnostics, see
[debug logging](DEBUG.md).

Sammā's source is distributed under the [MIT license](LICENSE). See
[NOTICE](NOTICE) for attribution. Third-party components have separate terms.
Before publishing source or binaries, review the [third-party notices](THIRD_PARTY_NOTICES.md),
especially the Nucleo icons and the source distribution requirements for FFmpeg and yt-dlp.

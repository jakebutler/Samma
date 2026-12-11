<p align="center">
  <img src="docs/assets/samma-icon.png" alt="Sammā" width="120" />
</p>

<h1 align="center">Sammā</h1>

<p align="center">
  <strong>Local-first voice dictation, meeting transcription, and reports for macOS.</strong><br/>
  Accurate speech on your machine — paste where you work.
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/github/license/jakebutler/Samma?style=flat-square" alt="MIT license" /></a>
  <a href=".nvmrc"><img src="https://img.shields.io/badge/node-24+-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+" /></a>
  <a href="https://github.com/jakebutler/Samma/releases"><img src="https://img.shields.io/github/v/release/jakebutler/Samma?include_prereleases&style=flat-square" alt="Latest release" /></a>
</p>

<p align="center">
  <a href="https://jakebutler.github.io/Samma/">Website</a> ·
  <a href="https://jakebutler.github.io/Samma/download/">Install</a> ·
  <a href="https://jakebutler.github.io/Samma/docs/">Docs</a>
</p>

---

Sammā turns your voice into text, notes, and actions from your desktop. Press a hotkey, speak, and your words appear at the cursor. Transcription runs locally with engines such as whisper.cpp, NVIDIA Parakeet, and Cohere Transcribe. Cloud speech APIs with **your own keys** (for example AssemblyAI or ElevenLabs) are optional. Sign-in and sync are optional when you want notes and settings across devices.

<p align="center">
  <img src="docs/assets/readme-local-first.svg" alt="Diagram: hotkey, capture, local transcribe, paste at cursor" width="720" />
</p>

The name comes from **Sammā Vācā** — *Right Speech*: worthwhile words should be true, beneficial, and timely. Sammā applies the same discipline to records you can keep on your machine. (Pronounced **SAH-muh**.)

## What it does

| Area | What you get |
| ---- | ------------ |
| **Voice dictation** | Global hotkey; transcribe and paste into any app |
| **Dictation translation** | Dictate in one language, paste in another |
| **AI agent** | Voice assistant with local models or your cloud keys; floating panel and in-place edits |
| **Meeting transcription** | Detects common meeting apps, records with consent, local transcription with speaker diarization, calendar-linked notes |
| **Typed reports** | Standup, tech review, sales, and discovery reports from meeting transcripts as Markdown notes |
| **Tutorials** | Narrated walkthroughs that export as Markdown with step-aligned screenshots |
| **Notes** | Folders, custom dictionary, semantic search, 100+ languages |
| **Audio import** | Transcribe audio and video files, with optional speaker detection |

## How processing works

Local mode keeps audio on your Mac. Optional cloud paths use credentials you configure in Settings.

```mermaid
flowchart LR
  HK[Hotkey] --> REC[Record audio]
  REC --> ROUTE{Route}
  ROUTE -->|Local mode| LOCAL[Local STT<br/>whisper.cpp · Parakeet · Cohere]
  ROUTE -->|Default / optional BYOK| CLOUD[Sammā Cloud or your API keys]
  LOCAL --> OUT[Cleanup & paste]
  CLOUD --> OUT
  OUT --> APP[Active application]
```

Meeting notes, the agent, and report generation can use **local LLMs** (llama.cpp) or cloud models you approve — same pattern: your machine first, your keys when you opt in.

## Get started (development)

| Step | Command |
| ---- | ------- |
| Clone | `git clone https://github.com/jakebutler/Samma.git` |
| Install | `cd Samma && npm install` |
| Run | `npm run dev` |

Requires **Node.js 24+** (see [`.nvmrc`](.nvmrc)). The Electron app lives at the repository root; `npm run dev` runs the renderer and main process together. **macOS release builds** are signed and notarized via the GitHub Actions workflows in [`.github/workflows/`](.github/workflows/).

## Documentation

| Topic | Location |
| ----- | -------- |
| Contributing | [`.github/CONTRIBUTING.md`](.github/CONTRIBUTING.md) · [Site contributing guide](https://jakebutler.github.io/Samma/docs/contributing) |
| Troubleshooting | [`TROUBLESHOOTING.md`](TROUBLESHOOTING.md) |
| Debug logging | [`DEBUG.md`](DEBUG.md) |
| Security | [`SECURITY.md`](SECURITY.md) |
| Enterprise / network | [`docs/network-allowlist.md`](docs/network-allowlist.md) · [`docs/enterprise-audio-runbook.md`](docs/enterprise-audio-runbook.md) |
| Model catalog | [`model-registry/`](model-registry/) — changes via [`model-registry/CONTRIBUTING.md`](model-registry/CONTRIBUTING.md) |

## Tech stack

| Layer | Technologies |
| ----- | ------------ |
| UI | React 19, TypeScript, Tailwind CSS v4, shadcn/ui |
| Desktop | Electron 43, better-sqlite3 |
| Local speech | whisper.cpp, sherpa-onnx (Parakeet), Cohere Transcribe |
| Local reasoning | llama.cpp |

## License

[MIT](LICENSE)

## Acknowledgments

Sammā is a hard fork of [OpenWhispr](https://github.com/OpenWhispr/openwhispr) — thanks to the OpenWhispr team for the foundation.

- **[OpenAI Whisper](https://github.com/openai/whisper)** — speech recognition model
- **[whisper.cpp](https://github.com/ggerganov/whisper.cpp)** — high-performance local inference
- **[NVIDIA Parakeet](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3)** — fast multilingual ASR
- **[sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx)** — ONNX runtime for Parakeet
- **[Hugging Face](https://huggingface.co/)** — model hosting
- **[llama.cpp](https://github.com/ggerganov/llama.cpp)** — local LLM inference
- **[Electron](https://www.electronjs.org/)** · **[React](https://react.dev/)** · **[shadcn/ui](https://ui.shadcn.com/)**
<p align="center">
  <img src="src/assets/logo.svg" alt="Samma" width="120" />
</p>

<h1 align="center">Samma</h1>

<p align="center">
  Local-first voice dictation, meeting transcription, and reports for macOS.<br/>
  Your words stay on your machine.
</p>

---

Samma turns your voice into text, notes, and actions from your desktop. Press a hotkey, speak, and your words appear at your cursor. Transcription runs locally with speech-to-text models like whisper.cpp, NVIDIA Parakeet, and Cohere Transcribe — your audio never leaves your device. Cloud transcription with your own API keys (AssemblyAI, ElevenLabs) is optional and off by default. No accounts, no telemetry, no hosted services.

The name comes from **Sammā Vācā** — Right Speech — the teaching that worthwhile speech must pass three gates: it must be true, it must be beneficial, and it must be said at the appropriate time. Samma runs on the same discipline: records that are accurate, useful, and delivered where you work — kept on your own machine because unrelinquished speech is the whole point. (Pronounced **SAH-muh**.)

## What it does

- **Voice dictation** — global hotkey to dictate into any app with automatic pasting
- **Dictation translation** — a dedicated hotkey to dictate in one language and paste the text in another
- **AI agent** — a named voice assistant that talks to local models or cloud providers with your own keys, edits highlighted text in place, and answers from a floating panel
- **Meeting transcription** — detects Google Meet and Zoom calls, records system audio with consent, transcribes locally with speaker diarization, and links notes to calendar events
- **Typed reports** — standup, tech review, sales, and discovery reports generated from meeting transcripts as searchable Markdown notes
- **Tutorials** — record narrated walkthroughs that become portable Markdown tutorials with screenshots aligned to each step
- **Notes** — create, organize, and search notes with folders, custom dictionary, and 100+ languages
- **Audio import** — transcribe existing audio and video files, with optional speaker detection

## Development

```bash
git clone https://github.com/jakebutler/gransper.git
cd gransper
npm install
npm run dev
```

Requires Node.js 24+. The desktop application lives at the repository root; `npm run dev` starts it in development mode.

Development agents start with [AGENTS.md](AGENTS.md). The [project handoff](HANDOFF.md) tracks live verification and remaining work.

The list of models the desktop app offers lives in [`model-registry`](model-registry/); see its [`CONTRIBUTING.md`](model-registry/CONTRIBUTING.md) to add or correct a model.

## Tech stack

React 19, TypeScript, Tailwind CSS v4, Electron 41, better-sqlite3, whisper.cpp, sherpa-onnx, shadcn/ui

## License

[MIT](LICENSE)

## Acknowledgments

Samma is a hard fork of [OpenWhispr](https://github.com/OpenWhispr/openwhispr) — thanks to the OpenWhispr team for building the foundation.

- **[OpenAI Whisper](https://github.com/openai/whisper)** — speech recognition model powering local transcription
- **[whisper.cpp](https://github.com/ggerganov/whisper.cpp)** — high-performance C++ implementation for local processing
- **[NVIDIA Parakeet](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3)** — fast multilingual ASR model
- **[sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx)** — cross-platform ONNX runtime for Parakeet inference
- **[Hugging Face](https://huggingface.co/)** — model hub hosting Whisper, Parakeet, and embedding model weights
- **[llama.cpp](https://github.com/ggerganov/llama.cpp)** — local LLM inference for AI text processing
- **[Electron](https://www.electronjs.org/)** — cross-platform desktop framework
- **[React](https://react.dev/)** — UI component library
- **[shadcn/ui](https://ui.shadcn.com/)** — accessible components built on Radix primitives

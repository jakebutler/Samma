# Samma third-party notices

Samma is a fork of [OpenWhispr](https://github.com/OpenWhispr/openwhispr).
See [NOTICE](NOTICE) and [LICENSE](LICENSE). Third-party components retain their own terms.
These notices describe the default desktop build and selected optional downloads.
Check the actual artifacts when overriding a version, mirror or build configuration.

## Executables and libraries shipped with the app

- **whisper.cpp** and **llama.cpp** — [MIT](third-party-licenses/ggml-MIT.txt),
  copyright 2023–2026 The ggml authors. Samma uses the
  [OpenWhispr whisper.cpp server build 0.0.11](https://github.com/OpenWhispr/whisper.cpp/releases/tag/0.0.11)
  and [llama-server b12110](https://github.com/ggml-org/llama.cpp/releases/tag/b12110).
  Model weights have separate terms.
- **[sherpa-onnx 1.13.8](https://github.com/k2-fsa/sherpa-onnx/releases/tag/v1.13.8)** —
  [Apache-2.0](third-party-licenses/Apache-2.0.txt). Samma takes the online and offline
  speech servers, speaker diarization executable and ONNX Runtime from the `-no-tts`
  archives. This avoids the GPL-3.0 espeak-ng code linked into the TTS builds' C API.
- **[ONNX Runtime](https://github.com/microsoft/onnxruntime)** —
  [MIT](third-party-licenses/ONNX-Runtime-MIT.txt), Microsoft Corporation.
  The npm lock pins `onnxruntime-node` 1.27.0. The separate sherpa-onnx runtime
  uses the [1.28.2 Apple Silicon library](https://github.com/csukuangfj/onnxruntime-libs/releases/tag/v1.28.2)
  in place of the original arm64 slice on macOS. The Windows download script renames
  the runtime DLL and updates the executables' imports.
- **Meeting echo cancellation** — `native/meeting-aec-helper` builds from
  [ChromiumOS WebRTC APM](https://chromium.googlesource.com/chromiumos/third_party/webrtc-apm/+/08f235eba0c247f8929045adb090d0b0445cf8ea/)
  ([BSD-3-Clause](third-party-licenses/WebRTC-BSD.txt), [patent grant](third-party-licenses/WebRTC-PATENTS.txt))
  and [Abseil](https://github.com/abseil/abseil-cpp/tree/9ac7062b1860d895fb5a8cbf58c3e9ef8f674b5f)
  (Apache-2.0). The links identify the local build's pinned commits. The prebuilt helper
  comes from [OpenWhispr releases](https://github.com/OpenWhispr/openwhispr/releases)
  using the latest matching `meeting-aec-helper-v` tag unless overridden.
- **macOS helpers** — the Core ML server uses
  [FluidAudio 0.15.5](https://github.com/FluidInference/FluidAudio/tree/19600a485baa4998812e4654b70d2bab8f2c9949)
  (Apache-2.0). MediaRemoteAdapter ships with its BSD-3-Clause notice at
  `bin/mediaremote-adapter.LICENSE` in the app resources.

### FFmpeg and yt-dlp

**Do not redistribute the default macOS arm64 FFmpeg binary.** The locked
[ffmpeg-static 5.3.0](https://www.npmjs.com/package/ffmpeg-static/v/5.3.0) npm package
(GPL-3.0-or-later) installs a separate executable from
[release b6.1.1](https://github.com/eugeneware/ffmpeg-static/releases/tag/b6.1.1).
The release tag alone does not identify the binary's version or licence. The following
checks use the embedded build configurations and SHA-256 of the decompressed files
before signing.

- `ffmpeg-darwin-arm64.gz` — FFmpeg 6.0, `--enable-gpl --enable-version3 --enable-nonfree`.
  Its libraries identify themselves as nonfree and unredistributable.
  SHA-256 `a90e3db6a3fd35f6074b013f948b1aa45b31c6375489d39e572bea3f18336584`.
- `ffmpeg-darwin-x64.gz` — FFmpeg 6.1.1-tessus, `--enable-gpl --enable-version3`
  (GPL-3.0-or-later).
  SHA-256 `ebdddc936f61e14049a2d4b549a412b8a40deeff6540e58a9f2a2da9e6b18894`.

Replace the arm64 executable with a verified redistributable build before publishing.
A source offer cannot cure the [nonfree restriction](https://github.com/FFmpeg/FFmpeg/blob/master/LICENSE.md).
Check each replacement with `ffmpeg -buildconf` and `ffmpeg -L`, including its linked
libraries. See [FFmpeg licensing](https://ffmpeg.org/legal.html).

**[yt-dlp 2026.07.04](https://github.com/yt-dlp/yt-dlp/releases/tag/2026.07.04)** —
the [PyInstaller executables](https://github.com/yt-dlp/yt-dlp/tree/2026.07.04#licensing),
including `yt-dlp_macos`, are GPL-3.0-or-later. The project's Unlicense applies to
its own source. Preserve the [bundled dependency notices](https://github.com/yt-dlp/yt-dlp/blob/2026.07.04/THIRD_PARTY_LICENSES.txt).

**For download distributors.** Include the [GPLv3 text](third-party-licenses/GPL-3.0.txt)
and applicable notices. Under section 6(d), offer equivalent access at no additional
charge to the complete Corresponding Source for each GPL executable distributed,
including covered dependencies, patches and build scripts. Put the source or clear
directions to it beside the binary download and keep it available, including when
using another server. Generic upstream links and this notice alone do not fulfill
that obligation. Section 6(b)'s written offer applies to physical distribution.

## Models included at build time

- [Silero VAD](https://github.com/snakers4/silero-vad) — [MIT](third-party-licenses/Silero-MIT.txt).
  The build downloads [GGML v5.1.2](https://huggingface.co/ggml-org/whisper-vad)
  and [silero_vad.onnx](https://github.com/k2-fsa/sherpa-onnx/releases/tag/asr-models).
- [pyannote segmentation 3.0](https://huggingface.co/pyannote/segmentation-3.0) —
  MIT, [ONNX conversion](https://github.com/k2-fsa/sherpa-onnx/releases/tag/speaker-segmentation-models).
  See also the [pyannote.audio notice](third-party-licenses/pyannote-audio-MIT.txt).
- [3D-Speaker CAM++](https://modelscope.cn/models/iic/speech_campplus_sv_zh_en_16k-common_advanced)
  — Apache-2.0, [Chinese–English 16 kHz advanced ONNX export](https://github.com/k2-fsa/sherpa-onnx/releases/tag/speaker-recongition-models).

## Optional models downloaded at runtime

Samma does not bundle the following speech recognition weights. The catalog uses
[quantized ONNX exports](https://github.com/k2-fsa/sherpa-onnx/releases/tag/asr-models)
and, where available, [Core ML conversions](https://huggingface.co/FluidInference).
The original model terms still apply to converted weights.

- NVIDIA [Parakeet TDT 0.6B v3](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3)
  and [Parakeet TDT/CTC 110M](https://huggingface.co/nvidia/parakeet-tdt_ctc-110m)
  — [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Credit NVIDIA and
  identify conversions or other changes when sharing.
- NVIDIA [Parakeet Unified EN 0.6B](https://huggingface.co/nvidia/parakeet-unified-en-0.6b)
  and [Nemotron Speech Streaming EN 0.6B](https://huggingface.co/nvidia/nemotron-speech-streaming-en-0.6b)
  — [NVIDIA Open Model License](https://www.nvidia.com/en-us/agreements/enterprise-software/nvidia-open-model-license/).
- NVIDIA [Nemotron 3.5 ASR Streaming 0.6B](https://huggingface.co/nvidia/nemotron-3.5-asr-streaming-0.6b)
  — [OpenMDW 1.1](https://openmdw.ai/license/1-1/).
- Cohere Labs [Transcribe 2B, March 2026](https://huggingface.co/CohereLabs/cohere-transcribe-03-2026)
  and [Transcribe 2.0 Nano GGUF](https://huggingface.co/cstr/cohere-transcribe-2.0-nano-GGUF/tree/e6ea048e799a67d0d41085ccb48d72f34a6aaecb)
  — Apache-2.0. Nano also downloads the [CrispASR v0.8.58 runtime](https://github.com/CrispStrobe/CrispASR/releases/tag/v0.8.58)
  ([MIT](https://github.com/CrispStrobe/CrispASR/blob/v0.8.58/LICENSE)).
- [Whisper](https://github.com/openai/whisper#license) — OpenAI's original weights
  are MIT-licensed. Check the model card for each separately trained or fine-tuned variant.
- Oruk [Orukeet](https://huggingface.co/oruk/orukeet) — CC BY-SA 4.0.
  [Fourier 2B](https://huggingface.co/oruk/oruk-fourier-2b) — CC BY-NC 4.0
  (noncommercial use only).

Older semantic search documentation mentions [Qdrant](https://github.com/qdrant/qdrant)
and [all-MiniLM-L6-v2](https://huggingface.co/sentence-transformers/all-MiniLM-L6-v2).
Both are Apache-2.0. The current desktop build and runtime do not fetch or package either.

## Fonts and icons

- [Onest](src/assets/fonts/Onest-OFL.txt), [Noto Sans](src/assets/fonts/NotoSans-OFL.txt)
  and [Caveat](third-party-licenses/Caveat-OFL.txt) use the SIL Open Font License 1.1.
  The first two families are vendored. Caveat comes from `@fontsource-variable/caveat` 5.3.0.
- [Blaze Type](https://blazetype.eu) Yowza and Yowza Soft are commercial fonts.
  The repository excludes the font files. A build with access to the private
  `yowza-v1` assets can embed them in the renderer. Confirm embedding and distribution
  rights before shipping such a build.
- [Nucleo](https://nucleoapp.com/license) retains rights to the icon artwork in
  `src/components/icons/nucleo/`. Samma's MIT licence does not grant reuse of those
  icons. Nucleo's standard terms allow up to 100 icons in publicly accessible source.
  The [extended licence](https://nucleoapp.com/extended-license) retains that limit.
  The 123 generated components exceed it. Obtain specific permission or reduce the
  public set to a permitted number under a valid licence.

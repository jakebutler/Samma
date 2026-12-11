const path = require("path");
const {
  COHERE_NANO_MODEL_ID,
  isCrispAsrPlatformSupported,
} = require("../models/appLocalSpeechModels.js");

const CRISPASR_UNSUPPORTED_CODE = "CRISPASR_UNSUPPORTED_PLATFORM";
const CRISPASR_BINARY = "crispasr";
const CRISPASR_THREADS = 4;
// A first run compiles Metal shaders (about 10 s on an M1); later runs decode at
// 20-30x realtime. The budget covers the slowest of those with room to spare.
const BASE_TIMEOUT_MS = 60_000;
const TIMEOUT_MS_PER_AUDIO_SECOND = 1_000;

// Pinned CrispASR CLI builds, by `${process.platform}-${process.arch}`.
const CRISPASR_RUNTIMES = {
  "darwin-arm64": {
    version: "v0.8.58",
    url: "https://github.com/CrispStrobe/CrispASR/releases/download/v0.8.58/crispasr-macos-arm64.tar.gz",
    sha256: "9808020c023e9f4de48295c36424a4e26e354e247de555ab888cf40ceafac7a1",
    sizeBytes: 19351862,
    // The archive's top-level directory; the binary loads its dylib from beside itself.
    dir: "crispasr-macos-arm64",
    files: [CRISPASR_BINARY, "libc2pa_c.dylib"],
  },
};

// GGUF weights per model ID, pinned to a Hugging Face revision.
const CRISPASR_MODELS = {
  [COHERE_NANO_MODEL_ID]: {
    url: "https://huggingface.co/cstr/cohere-transcribe-2.0-nano-GGUF/resolve/e6ea048e799a67d0d41085ccb48d72f34a6aaecb/cohere-transcribe-2-nano-q8_0.gguf",
    sha256: "190d17c4cc5eb57cea55d4b8dae41ec1c033c6f7e8a7bd1efcd526d0cc4e9037",
    sizeBytes: 504498240,
    fileName: "cohere-transcribe-2-nano-q8_0.gguf",
  },
};

function getCrispAsrRuntime(platform = process.platform, arch = process.arch) {
  if (!isCrispAsrPlatformSupported(platform, arch)) return null;
  return CRISPASR_RUNTIMES[`${platform}-${arch}`] ?? null;
}

function getCrispAsrModel(modelId) {
  return Object.hasOwn(CRISPASR_MODELS, modelId) ? CRISPASR_MODELS[modelId] : null;
}

// What an install leaves in the model's directory. Off a supported machine the runtime
// files never exist there, so the model never reads as downloaded.
function getCrispAsrModelFiles(modelId, platform = process.platform, arch = process.arch) {
  const model = getCrispAsrModel(modelId);
  if (!model) return [];
  const runtime = getCrispAsrRuntime(platform, arch) ?? CRISPASR_RUNTIMES["darwin-arm64"];
  return [model.fileName, ...runtime.files.map((file) => path.posix.join(runtime.dir, file))];
}

function createUnsupportedError() {
  return Object.assign(new Error("Cohere Transcribe 2 Nano runs only on Apple Silicon Macs."), {
    code: CRISPASR_UNSUPPORTED_CODE,
  });
}

// The model recognizes its 14 languages by itself, so anything else is left to it.
function resolveCrispAsrLanguage(language, supportedLanguages = []) {
  const base =
    typeof language === "string"
      ? language.trim().replace(/_/g, "-").split("-")[0].toLowerCase()
      : "";
  return supportedLanguages.includes(base) ? base : "auto";
}

function buildCrispAsrArgs({ modelPath, audioPath, language, threads = CRISPASR_THREADS }) {
  return [
    "-m",
    modelPath,
    "-f",
    audioPath,
    "-l",
    language || "auto",
    "-t",
    String(threads),
    "--transcript-mode",
    "verbatim",
    // Only the transcript reaches stdout, without timestamps.
    "-np",
    "-nt",
  ];
}

function parseCrispAsrOutput(stdout) {
  return String(stdout ?? "")
    .replace(/\s+/g, " ")
    .trim();
}

function crispAsrTimeoutMs(durationSeconds) {
  const seconds = Number.isFinite(durationSeconds) && durationSeconds > 0 ? durationSeconds : 0;
  return BASE_TIMEOUT_MS + Math.ceil(seconds * TIMEOUT_MS_PER_AUDIO_SECOND);
}

// 16 kHz mono PCM16, as convertToWav writes it; the header is close enough to ignore.
function wavDurationSeconds(byteLength) {
  return Math.max(0, byteLength - 44) / (16000 * 2);
}

module.exports = {
  CRISPASR_UNSUPPORTED_CODE,
  CRISPASR_BINARY,
  CRISPASR_RUNTIMES,
  CRISPASR_MODELS,
  getCrispAsrRuntime,
  getCrispAsrModel,
  getCrispAsrModelFiles,
  createUnsupportedError,
  resolveCrispAsrLanguage,
  buildCrispAsrArgs,
  parseCrispAsrOutput,
  crispAsrTimeoutMs,
  wavDurationSeconds,
};

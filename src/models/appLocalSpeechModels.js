// Local speech models the app runs on an engine model-registry/'s schema has no type for.
// They join the bundled catalog here, so pickers, settings and the local model policy know
// their IDs. Their downloads are pinned in the engine's manager (crispAsr.js), not here,
// so the catalog carries no URL a publication could move.
export const CRISPASR_MODEL_TYPE = "crispasr";
export const COHERE_NANO_MODEL_ID = "cohere-transcribe-2-nano";

const COHERE_LANGUAGES = [
  "ar",
  "de",
  "el",
  "en",
  "es",
  "fr",
  "it",
  "ja",
  "ko",
  "nl",
  "pl",
  "pt",
  "vi",
  "zh",
];

const APP_PARAKEET_MODELS = {
  [COHERE_NANO_MODEL_ID]: {
    name: "Cohere Transcribe 2 Nano",
    description: "Small, fast Cohere model for Apple Silicon Macs (14 languages). Runs on CrispASR",
    descriptionKey: "models.descriptions.cohere.cohere_transcribe_2_nano",
    size: "524MB",
    sizeMb: 524,
    // The GGUF plus the CrispASR runtime archive.
    expectedSizeBytes: 523850102,
    language: "multilingual",
    supportedLanguages: COHERE_LANGUAGES,
    runtime: "offline",
    modelType: CRISPASR_MODEL_TYPE,
    organization: { id: "cohere", name: "Cohere" },
    license: "Apache-2.0",
    modelCardUrl: "https://huggingface.co/cstr/cohere-transcribe-2.0-nano-GGUF",
  },
};

export function withAppLocalSpeechModels(catalog) {
  const listed = catalog.parakeetModels ?? {};
  const added = Object.fromEntries(
    Object.entries(APP_PARAKEET_MODELS).filter(([id]) => !Object.hasOwn(listed, id))
  );
  return { ...catalog, parakeetModels: { ...listed, ...structuredClone(added) } };
}

// CrispASR ships a macOS x86_64 build too, but only Apple Silicon has been measured.
export function isCrispAsrPlatformSupported(platform, arch) {
  return platform === "darwin" && arch === "arm64";
}

/** Whether this machine can download and run a catalog speech model. */
export function isLocalSpeechModelAvailable(model, { platform, arch }) {
  return model?.modelType !== CRISPASR_MODEL_TYPE || isCrispAsrPlatformSupported(platform, arch);
}

/** The local transcription provider whose model setting holds a model of this type. */
export function localProviderForModelType(modelType) {
  return modelType === "cohere-transcribe" || modelType === CRISPASR_MODEL_TYPE
    ? "cohere"
    : "nvidia";
}

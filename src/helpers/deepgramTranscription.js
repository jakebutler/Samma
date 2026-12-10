const { net } = require("electron");
const debugLogger = require("./debugLogger");
const {
  PROVIDER_ERROR_CODES,
  providerHttpError,
  providerError,
  redactProviderBody,
} = require("./providerHttpErrors");
const DeepgramStreaming = require("./deepgramStreaming");

// Nova batch listen is not OpenAI-compatible; authenticate with Token and
// post raw audio. Proxied through main like ElevenLabs / AssemblyAI Dictation.
const DEEPGRAM_LISTEN_URL = "https://api.deepgram.com/v1/listen";
const DEFAULT_MODEL = "nova-3";

function mimeForFileName(fileName, contentType) {
  if (contentType && contentType !== "application/octet-stream") return contentType;
  const lower = String(fileName || "").toLowerCase();
  if (lower.endsWith(".wav")) return "audio/wav";
  if (lower.endsWith(".mp3")) return "audio/mpeg";
  if (lower.endsWith(".flac")) return "audio/flac";
  if (lower.endsWith(".ogg")) return "audio/ogg";
  if (lower.endsWith(".webm")) return "audio/webm";
  if (lower.endsWith(".m4a") || lower.endsWith(".mp4")) return "audio/mp4";
  return "application/octet-stream";
}

/**
 * Transcribe a finished recording with Deepgram Nova (batch /listen).
 *
 * @param {{
 *   audioBuffer: ArrayBuffer | Buffer,
 *   model?: string,
 *   fileName?: string,
 *   contentType?: string,
 *   language?: string,
 *   apiKey: string,
 *   signal?: AbortSignal,
 *   keyterms?: string[],
 *   fetchImpl?: typeof fetch,
 * }} options
 */
async function transcribeWithDeepgram({
  audioBuffer,
  model = DEFAULT_MODEL,
  fileName = "audio.wav",
  contentType,
  language,
  apiKey,
  signal,
  keyterms,
  fetchImpl,
}) {
  if (!apiKey?.trim()) {
    throw providerError(PROVIDER_ERROR_CODES.KEY_MISSING, {
      provider: "Deepgram",
      surface: "transcription",
    });
  }

  // Same language → model fallback as live streaming (Nova-3 → Nova-2).
  const resolvedModel = DeepgramStreaming.resolveListenModel({
    model: model || DEFAULT_MODEL,
    language,
    mode: "byok",
  });

  const params = new URLSearchParams({
    model: resolvedModel,
    punctuate: "true",
    smart_format: "true",
  });
  // Match streaming: auto uses Nova-3 multilingual; a concrete language is set.
  if (language && language !== "auto") {
    params.set("language", language);
  } else if (resolvedModel === "nova-3") {
    params.set("language", "multi");
  }
  if (Array.isArray(keyterms)) {
    // Nova-3 uses "keyterm", Nova-2 uses "keywords" — same as deepgramStreaming.
    const paramName = resolvedModel.startsWith("nova-2") ? "keywords" : "keyterm";
    for (const word of keyterms) {
      if (typeof word === "string" && word.trim()) params.append(paramName, word.trim());
    }
  }

  const body = Buffer.isBuffer(audioBuffer) ? audioBuffer : Buffer.from(audioBuffer);
  const doFetch = fetchImpl || ((url, init) => net.fetch(url, { ...init, redirect: "error" }));
  const response = await doFetch(`${DEEPGRAM_LISTEN_URL}?${params}`, {
    method: "POST",
    headers: {
      Authorization: `Token ${apiKey.trim()}`,
      "Content-Type": mimeForFileName(fileName, contentType),
    },
    body,
    signal,
    redirect: "error",
  });

  const textBody = await response.text();
  if (!response.ok) {
    debugLogger.warn("Deepgram listen failed", {
      status: response.status,
      body: redactProviderBody(textBody),
    });
    throw providerHttpError({
      provider: "Deepgram",
      status: response.status,
      body: textBody,
      headers: response.headers,
      model: resolvedModel,
      surface: "transcription",
      settingsTarget: "speechToText",
    });
  }

  let json;
  try {
    json = JSON.parse(textBody);
  } catch {
    throw providerError(PROVIDER_ERROR_CODES.ERROR, {
      provider: "Deepgram",
      surface: "transcription",
      technicalDetails: {
        underlyingError: redactProviderBody(textBody).slice(0, 200),
      },
    });
  }

  const alt = json?.results?.channels?.[0]?.alternatives?.[0];
  const text = typeof alt?.transcript === "string" ? alt.transcript.trim() : "";

  return {
    text,
    model: resolvedModel,
    source: "deepgram",
    durationSec: json?.metadata?.duration,
  };
}

module.exports = {
  transcribeWithDeepgram,
  DEEPGRAM_LISTEN_URL,
  DEFAULT_MODEL,
};

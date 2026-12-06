/**
 * Post-meeting premium batch transcription (Phase 4a).
 *
 * Runs after a meeting ends: uploads the session's raw PCM to AssemblyAI's
 * batch API or ElevenLabs Scribe, and returns timed, speaker-labelled
 * segments tagged with the provider's provenance. Pure orchestration — key
 * reads, PCM acquisition, and note writes live in the callers, so every
 * branch is testable with a mocked fetch.
 *
 * API shapes verified against provider docs on Dec 6, 2026:
 * - AssemblyAI: POST /v2/upload (octet-stream, raw `authorization` header) →
 *   POST /v2/transcript (`speech_models` + `speaker_labels`) → poll
 *   GET /v2/transcript/{id}; poll GETs are capped at 60 req/min per key.
 * - Scribe: POST /v1/speech-to-text, synchronous, word-level items.
 */

const fs = require("fs");
const path = require("path");
const { net } = require("electron");
const { PROVIDER_ERROR_CODES } = require("./providerHttpErrors");
const { pcm16ToWav } = require("../utils/audioUtils");
const { transcribeWithElevenLabs } = require("./elevenLabsTranscription");

const ASSEMBLYAI_BASE_URL = "https://api.assemblyai.com/v2";
// The accuracy flagship; the API default for new accounts. One string to swap.
const ASSEMBLYAI_STT_MODEL = "assemblyai-stt-3-7";
const ELEVENLABS_SCRIBE_MODEL = "scribe_v3";

// A finished recording needs no sub-second latency; 5 s sits far inside the
// 60 req/min poll cap even with several meetings finishing at once.
const POLL_INTERVAL_MS = 5000;
const POLL_CAP_MS = 15 * 60 * 1000;

// The meeting taps record PCM16 mono at the native capture rate (24 kHz).
const PCM_SAMPLE_RATE = 24000;

class PremiumTranscriptionError extends Error {
  constructor(message, { code, retryAfterMs = null } = {}) {
    super(message);
    this.name = "PremiumTranscriptionError";
    this.code = code || PROVIDER_ERROR_CODES.ERROR;
    this.retryAfterMs = retryAfterMs;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A meeting start's options → the premium batch plan to run at stop, or null
 * when the meeting did not opt in (the setting is "off", the default).
 */
const resolveMeetingPremiumPlan = (options) => {
  const provider = options?.meetingPremiumProvider;
  return provider === "assemblyai" || provider === "scribe" ? { provider } : null;
};

const requireApiKey = (apiKey) => {
  if (typeof apiKey !== "string" || !apiKey.trim()) {
    throw new PremiumTranscriptionError("No API key saved for this provider", {
      code: PROVIDER_ERROR_CODES.KEY_MISSING,
    });
  }
  return apiKey;
};

/** AssemblyAI utterances → store-shaped segments, ms offsets → epoch-ms. */
const mapAssemblyAiUtterances = (
  utterances,
  { recordingStartedAt, source = "system", toTimelineMs }
) =>
  (Array.isArray(utterances) ? utterances : [])
    .filter((utterance) => typeof utterance?.text === "string" && utterance.text.trim())
    .map((utterance) => ({
      text: utterance.text,
      source,
      ...(Number.isFinite(utterance.start) && recordingStartedAt != null
        ? {
            timestamp:
              recordingStartedAt + (toTimelineMs ? toTimelineMs(utterance.start) : utterance.start),
          }
        : {}),
      ...(Number.isFinite(utterance.end) && recordingStartedAt != null
        ? {
            endTimestamp:
              recordingStartedAt + (toTimelineMs ? toTimelineMs(utterance.end) : utterance.end),
          }
        : {}),
      ...(utterance.speaker != null ? { speaker: String(utterance.speaker) } : {}),
      transcriptionSource: "assemblyai",
    }));

/** Scribe's grouped word segments (seconds) → store-shaped epoch-ms rows. */
const mapScribeSegments = (segments, { recordingStartedAt, source = "system", toTimelineMs }) =>
  (Array.isArray(segments) ? segments : [])
    .filter((segment) => typeof segment?.text === "string" && segment.text.trim())
    .map((segment) => ({
      text: segment.text,
      source,
      ...(Number.isFinite(segment.start) && recordingStartedAt != null
        ? {
            timestamp:
              recordingStartedAt +
              (toTimelineMs ? toTimelineMs(segment.start * 1000) : segment.start * 1000),
          }
        : {}),
      ...(Number.isFinite(segment.end) && recordingStartedAt != null
        ? {
            endTimestamp:
              recordingStartedAt +
              (toTimelineMs ? toTimelineMs(segment.end * 1000) : segment.end * 1000),
          }
        : {}),
      ...(segment.speaker != null ? { speaker: String(segment.speaker) } : {}),
      transcriptionSource: "scribe",
    }));

const readJson = async (response) => {
  try {
    return await response.json();
  } catch (error) {
    return null;
  }
};

const assemblyAiUpload = async (wavBuffer, apiKey, { fetchImpl, signal }) => {
  const response = await fetchImpl(`${ASSEMBLYAI_BASE_URL}/upload`, {
    method: "POST",
    // The batch API authenticates with the raw key, no Bearer prefix.
    headers: { authorization: apiKey, "content-type": "application/octet-stream" },
    body: wavBuffer,
    ...(signal ? { signal } : {}),
  });
  const body = await readJson(response);
  if (!response.ok || typeof body?.upload_url !== "string") {
    throw new PremiumTranscriptionError(
      body?.error ?? `AssemblyAI upload failed with status ${response.status}`,
      { code: response.status === 401 ? PROVIDER_ERROR_CODES.AUTH_FAILED : undefined }
    );
  }
  return body.upload_url;
};

const assemblyAiSubmit = async (uploadUrl, apiKey, { fetchImpl, signal }) => {
  const response = await fetchImpl(`${ASSEMBLYAI_BASE_URL}/transcript`, {
    method: "POST",
    headers: { authorization: apiKey, "content-type": "application/json" },
    body: JSON.stringify({
      audio_url: uploadUrl,
      speech_models: [ASSEMBLYAI_STT_MODEL],
      speaker_labels: true,
    }),
    ...(signal ? { signal } : {}),
  });
  const body = await readJson(response);
  if (!response.ok || typeof body?.id !== "string") {
    throw new PremiumTranscriptionError(
      body?.error ?? `AssemblyAI submit failed with status ${response.status}`,
      {
        code:
          response.status === 401
            ? PROVIDER_ERROR_CODES.AUTH_FAILED
            : response.status === 429
              ? PROVIDER_ERROR_CODES.RATE_LIMITED
              : undefined,
      }
    );
  }
  return body.id;
};

const pollDelayMs = (response, fallbackMs) => {
  const retryAfterSeconds = Number(response.headers?.get?.("retry-after"));
  return Number.isFinite(retryAfterSeconds) && retryAfterSeconds >= 0
    ? Math.max(retryAfterSeconds * 1000, fallbackMs)
    : fallbackMs;
};

const assemblyAiPoll = async (
  transcriptId,
  apiKey,
  { fetchImpl, signal, pollIntervalMs, pollCapMs }
) => {
  const deadline = Date.now() + (pollCapMs || POLL_CAP_MS);
  const baseWaitMs = pollIntervalMs || POLL_INTERVAL_MS;
  let waitMs = baseWaitMs;
  while (Date.now() < deadline) {
    await sleep(waitMs);
    signal?.throwIfAborted();
    waitMs = baseWaitMs;
    const response = await fetchImpl(`${ASSEMBLYAI_BASE_URL}/transcript/${transcriptId}`, {
      method: "GET",
      headers: { authorization: apiKey },
      ...(signal ? { signal } : {}),
    });
    if (response.status === 429) {
      // The 60 req/min cap can bite when several meetings finish at once;
      // Retry-After says how long this key+transcript stays throttled.
      waitMs = pollDelayMs(response, baseWaitMs * 2);
      continue;
    }
    if (response.status === 401 || response.status === 403) {
      throw new PremiumTranscriptionError("AssemblyAI rejected the saved API key", {
        code: PROVIDER_ERROR_CODES.AUTH_FAILED,
      });
    }
    const body = await readJson(response);
    if (!response.ok) {
      throw new PremiumTranscriptionError(
        body?.error ?? `AssemblyAI poll failed with status ${response.status}`
      );
    }
    if (body?.status === "completed") return body;
    if (body?.status === "error") {
      throw new PremiumTranscriptionError(body?.error || "AssemblyAI transcription failed", {
        code: PROVIDER_ERROR_CODES.ERROR,
      });
    }
  }
  throw new PremiumTranscriptionError("AssemblyAI transcription did not finish in time", {
    code: PROVIDER_ERROR_CODES.TIMEOUT,
  });
};

/** Raw meeting PCM (or any audio file) → the bytes both providers accept. */
const readMeetingAudio = (pcmPath) => {
  const buffer = fs.readFileSync(pcmPath);
  return path.extname(pcmPath).toLowerCase() === ".pcm"
    ? // A WAV envelope preserves the tap's 24 kHz mono shape; providers
      // re-encode containers themselves, and pcm-to-mp3 adds a dependency
      // this path doesn't need.
      {
        buffer: pcm16ToWav(buffer, PCM_SAMPLE_RATE),
        fileName: "meeting.wav",
        contentType: "audio/wav",
      }
    : { buffer, fileName: path.basename(pcmPath), contentType: undefined };
};

/**
 * Transcribes a finished meeting's audio with one premium batch provider.
 * Returns store-shaped segments (epoch-ms timestamps when
 * `recordingStartedAt` is given), the provider's own duration reading for
 * usage accounting, and the model that answered.
 */
const transcribeMeetingAudioPremium = async ({
  provider,
  apiKey,
  pcmPath,
  recordingStartedAt = null,
  // The capture channel the meeting actually recorded, so premium rows keep
  // the self-side labeling the local rows had.
  source = "system",
  // Maps a raw PCM offset (ms) onto the capture timeline, closing gaps the
  // tap stalled through; absent, offsets pass through unchanged.
  toTimelineMs,
  fetchImpl,
  signal,
  // Injectable so tests don't wait out the real poll cadence.
  pollIntervalMs,
  pollCapMs,
}) => {
  requireApiKey(apiKey);
  const doFetch = fetchImpl || ((url, init) => net.fetch(url, init));
  const { buffer, fileName, contentType } = readMeetingAudio(pcmPath);

  if (provider === "assemblyai") {
    const uploadUrl = await assemblyAiUpload(buffer, apiKey, { fetchImpl: doFetch, signal });
    const transcriptId = await assemblyAiSubmit(uploadUrl, apiKey, {
      fetchImpl: doFetch,
      signal,
    });
    const result = await assemblyAiPoll(transcriptId, apiKey, {
      fetchImpl: doFetch,
      signal,
      pollIntervalMs,
      pollCapMs,
    });
    return {
      segments: mapAssemblyAiUtterances(result.utterances, {
        recordingStartedAt,
        source,
        toTimelineMs,
      }),
      audioDurationSeconds: Number.isFinite(result.audio_duration) ? result.audio_duration : null,
      model: result.speech_model_used ?? ASSEMBLYAI_STT_MODEL,
    };
  }

  if (provider === "scribe") {
    const result = await transcribeWithElevenLabs(
      {
        audioBuffer: buffer,
        model: ELEVENLABS_SCRIBE_MODEL,
        fileName,
        contentType,
        diarize: true,
        timestamps: "word",
        apiKey,
        signal,
      },
      doFetch
    );
    const lastEnd = (result.segments ?? []).at(-1)?.end;
    return {
      segments: mapScribeSegments(result.segments, { recordingStartedAt, source, toTimelineMs }),
      audioDurationSeconds: Number.isFinite(lastEnd) ? lastEnd : null,
      model: result.model ?? ELEVENLABS_SCRIBE_MODEL,
    };
  }

  throw new PremiumTranscriptionError(`Unknown premium transcription provider: ${provider}`);
};

module.exports = {
  POLL_INTERVAL_MS,
  POLL_CAP_MS,
  PremiumTranscriptionError,
  mapAssemblyAiUtterances,
  mapScribeSegments,
  resolveMeetingPremiumPlan,
  transcribeMeetingAudioPremium,
};

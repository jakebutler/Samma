/**
 * Usage meters for the premium batch providers (Phase 4c).
 *
 * Reads each provider's account surface and returns what its billing basis
 * measures — AssemblyAI seconds, Scribe characters — so the UI can render
 * "used vs allowance" without knowing either API. Pure orchestration like
 * meetingPremiumTranscription.js: key reads and IPC live in the callers, and
 * every branch is testable with a mocked fetch.
 *
 * Endpoint shapes verified against provider docs on Dec 6, 2026:
 * - AssemblyAI has no usage endpoint; its transcript list stands in (the same
 *   probe providerConnectionTest.js uses to vouch for a key). Each item
 *   carries `status`, `created` (ISO) and `audio_duration` in seconds — the
 *   exact quantity batch billing prorates. Failed transcripts are generally
 *   not charged, so only `completed` rows count. The list reaches back 30
 *   days, so a long month's first days can fall off its window near month
 *   end: the meter may undercount slightly, never overcount.
 * - Scribe usage rides the account subscription: GET /v1/user/subscription
 *   (`xi-api-key`) → `character_count` vs `character_limit` and
 *   `next_character_count_reset_unix`. The response carries no STT-specific
 *   fields; credits are shared across ElevenLabs products.
 */

const crypto = require("crypto");
const { net } = require("electron");
const { PROVIDER_ERROR_CODES } = require("./providerHttpErrors");
const {
  ASSEMBLYAI_USAGE_ALLOWANCE_SECONDS: ASSEMBLYAI_FREE_ALLOWANCE_SECONDS,
  PREMIUM_USAGE_TTL_MS,
} = require("./meetingPremiumUsageConstants.ts");

const ASSEMBLYAI_BASE_URL = "https://api.assemblyai.com/v2";
const ELEVENLABS_SUBSCRIPTION_URL = "https://api.elevenlabs.io/v1/user/subscription";

// One page is 200 transcripts; a busy month of meetings fits, but following
// `next_url` keeps the sum honest instead of silently counting page one.
const ASSEMBLYAI_PAGE_LIMIT = 200;
const ASSEMBLYAI_MAX_PAGES = 10;

// Provider id → the secretKeys.js manifest accessor for its key.
const USAGE_KEY_ACCESSORS = Object.freeze({
  assemblyai: "getAssemblyAIKey",
  scribe: "getElevenlabsKey",
});

class PremiumUsageError extends Error {
  constructor(message, { code } = {}) {
    super(message);
    this.name = "PremiumUsageError";
    this.code = code || PROVIDER_ERROR_CODES.UNAVAILABLE;
  }
}

const reasonForCode = (code) => {
  if (code === PROVIDER_ERROR_CODES.AUTH_FAILED) return "auth_failed";
  if (code === PROVIDER_ERROR_CODES.RATE_LIMITED) return "rate_limited";
  return "unavailable";
};

/**
 * Completed transcripts created inside the month of `nowMs` → usage. The
 * list endpoint's item shape (id, status, created, audio_duration) is all
 * this reads; anything else in the payload is ignored.
 */
const monthUsageFromTranscripts = (transcripts, nowMs) => {
  const now = new Date(nowMs);
  const monthStartMs = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
  let monthSeconds = 0;
  let transcriptCount = 0;
  for (const transcript of Array.isArray(transcripts) ? transcripts : []) {
    if (transcript?.status !== "completed") continue;
    const createdMs = Date.parse(typeof transcript.created === "string" ? transcript.created : "");
    if (!Number.isFinite(createdMs) || createdMs < monthStartMs) continue;
    transcriptCount += 1;
    if (Number.isFinite(transcript.audio_duration)) monthSeconds += transcript.audio_duration;
  }
  return { monthSeconds, transcriptCount };
};

/** The subscription fields the Scribe meter needs, or null when they're absent. */
const mapScribeUsage = (body) => {
  const characterCount = body?.character_count;
  const characterLimit = body?.character_limit;
  if (typeof characterCount !== "number" || typeof characterLimit !== "number") return null;
  const resetUnix = body?.next_character_count_reset_unix;
  return {
    characterCount,
    characterLimit,
    resetUnix: Number.isFinite(resetUnix) ? resetUnix : null,
  };
};

const readJson = async (response) => {
  try {
    return await response.json();
  } catch {
    return null;
  }
};

const refuse = async (response, provider) => {
  const body = await readJson(response);
  const message =
    body?.error ??
    body?.detail ??
    `${provider} usage request failed with status ${response.status}`;
  throw new PremiumUsageError(typeof message === "string" ? message : "usage request failed", {
    code:
      response.status === 401 || response.status === 403
        ? PROVIDER_ERROR_CODES.AUTH_FAILED
        : response.status === 429
          ? PROVIDER_ERROR_CODES.RATE_LIMITED
          : undefined,
  });
};

/**
 * The key's month so far, from AssemblyAI's transcript list. Follows
 * `next_url` while the oldest page edge still sits inside the month (the
 * list sorts newest → oldest), capped at MAX_PAGES.
 */
const fetchAssemblyAiUsage = async (apiKey, { fetchImpl, signal, nowMs = Date.now() } = {}) => {
  const doFetch = fetchImpl || ((url, init) => net.fetch(url, init));
  const now = new Date(nowMs);
  const monthStartMs = new Date(now.getFullYear(), now.getMonth(), 1).getTime();

  const transcripts = [];
  let url = `${ASSEMBLYAI_BASE_URL}/transcript?limit=${ASSEMBLYAI_PAGE_LIMIT}&status=completed`;
  for (let page = 0; url && page < ASSEMBLYAI_MAX_PAGES; page += 1) {
    const response = await doFetch(url, {
      // The batch API authenticates with the raw key, no Bearer prefix.
      headers: { authorization: apiKey },
      ...(signal ? { signal } : {}),
    });
    if (!response.ok) await refuse(response, "AssemblyAI");
    const body = await readJson(response);
    const pageTranscripts = Array.isArray(body?.transcripts) ? body.transcripts : [];
    transcripts.push(...pageTranscripts);
    // Sorted newest → oldest: once a page ends inside the month, older pages
    // hold nothing the meter could count.
    const lastCreated = Date.parse(
      typeof pageTranscripts.at(-1)?.created === "string" ? pageTranscripts.at(-1).created : ""
    );
    url =
      pageTranscripts.length > 0 && (Number.isNaN(lastCreated) || lastCreated >= monthStartMs)
        ? typeof body?.page_details?.next_url === "string"
          ? body.page_details.next_url
          : null
        : null;
  }
  return {
    status: "ok",
    provider: "assemblyai",
    usage: { kind: "assemblyai", ...monthUsageFromTranscripts(transcripts, nowMs) },
  };
};

/** The key's subscription, from ElevenLabs' account API. */
const fetchScribeUsage = async (apiKey, { fetchImpl, signal } = {}) => {
  const doFetch = fetchImpl || ((url, init) => net.fetch(url, init));
  const response = await doFetch(ELEVENLABS_SUBSCRIPTION_URL, {
    headers: { "xi-api-key": apiKey },
    ...(signal ? { signal } : {}),
  });
  if (!response.ok) await refuse(response, "ElevenLabs");
  const usage = mapScribeUsage(await readJson(response));
  if (!usage) {
    throw new PremiumUsageError("ElevenLabs subscription response did not carry usage fields");
  }
  return { status: "ok", provider: "scribe", usage: { kind: "scribe", ...usage } };
};

/**
 * One provider's meter read. Key absence is the caller's check (the IPC
 * handler owns it, so the renderer can distinguish `key_missing`); everything
 * this throws maps to a failure reason the UI renders as "unavailable".
 */
const fetchPremiumProviderUsage = async (provider, apiKey, options = {}) => {
  try {
    if (provider === "assemblyai") return await fetchAssemblyAiUsage(apiKey, options);
    if (provider === "scribe") return await fetchScribeUsage(apiKey, options);
    throw new PremiumUsageError(`Unknown premium transcription provider: ${provider}`);
  } catch (error) {
    if (error instanceof PremiumUsageError) {
      return { status: "failed", provider, reason: reasonForCode(error.code) };
    }
    // Network failure (or anything unexpected): no verdict on the account.
    return { status: "failed", provider, reason: "unavailable" };
  }
};

// Only a hash crosses the cache — a key's value never lands in a lookup key
// or a stored result (same discipline as connectionCheckCache.js).
const usageCacheKey = (provider, apiKey) =>
  crypto.createHash("sha256").update(`${provider}:${apiKey}`).digest("hex");

/**
 * Per-provider TTL cache over meter reads. A success is reused until the TTL
 * lapses or the key changes; a failure is never reused, so the next ask
 * reaches the provider again. Concurrent asks share one in-flight read.
 */
const createPremiumUsageMeterCache = ({ ttlMs = PREMIUM_USAGE_TTL_MS, now = Date.now } = {}) => {
  const fresh = new Map();
  const inFlight = new Map();
  return function cachedPremiumUsage(provider, apiKey, fetchUsage) {
    const digest = usageCacheKey(provider, apiKey);
    const cached = fresh.get(provider);
    if (cached?.keyDigest !== digest) fresh.delete(provider);
    else if (now() < cached.until) return Promise.resolve(cached.value);
    const flightKey = `${provider}:${digest}`;
    let running = inFlight.get(flightKey);
    if (!running) {
      running = Promise.resolve()
        .then(() => fetchUsage())
        .then((result) => {
          // Only a success is reused; a failure result falls through so the
          // next ask reaches the provider again.
          if (result?.status === "ok") {
            fresh.set(provider, { keyDigest: digest, until: now() + ttlMs, value: result });
          }
          return result;
        })
        .finally(() => inFlight.delete(flightKey));
      inFlight.set(flightKey, running);
    }
    return running;
  };
};

/**
 * The `get-premium-provider-usage` IPC handler. Reads the saved key for the
 * asked provider from the main process's own accessors (secretKeys.js
 * manifest); without one the meter reads `key_missing` — a state the UI
 * shows as "no key", distinct from a failed fetch.
 */
const createPremiumUsageIpcHandler = ({
  environmentManager,
  cache = createPremiumUsageMeterCache(),
  fetchImpl,
} = {}) => {
  const handlers = {
    assemblyai: (apiKey, options) => fetchPremiumProviderUsage("assemblyai", apiKey, options),
    scribe: (apiKey, options) => fetchPremiumProviderUsage("scribe", apiKey, options),
  };
  return async (provider) => {
    const accessor = USAGE_KEY_ACCESSORS[provider];
    const run = handlers[provider];
    if (!accessor || !run) return { status: "failed", provider, reason: "unavailable" };
    const apiKey = environmentManager?.[accessor]?.();
    if (typeof apiKey !== "string" || !apiKey.trim()) {
      return { status: "failed", provider, reason: "key_missing" };
    }
    return cache(provider, apiKey, () => run(apiKey, { fetchImpl }));
  };
};

module.exports = {
  ASSEMBLYAI_PAGE_LIMIT,
  ASSEMBLYAI_MAX_PAGES,
  PremiumUsageError,
  monthUsageFromTranscripts,
  mapScribeUsage,
  fetchAssemblyAiUsage,
  fetchScribeUsage,
  fetchPremiumProviderUsage,
  createPremiumUsageMeterCache,
  createPremiumUsageIpcHandler,
};

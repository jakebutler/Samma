const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

// The usage helper reads electron only for net.fetch; tests always inject
// their own fetch, so the stub just satisfies the require (same pattern as
// meetingPremiumTranscription.test.js).
const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === "electron") {
    return { net: { fetch: async () => { throw new Error("net.fetch must not be reached in tests"); } } };
  }
  return originalLoad.call(this, request, parent, isMain);
};

const {
  monthUsageFromTranscripts,
  mapScribeUsage,
  fetchAssemblyAiUsage,
  fetchScribeUsage,
  fetchPremiumProviderUsage,
  createPremiumUsageMeterCache,
  createPremiumUsageIpcHandler,
} = require("../../src/helpers/meetingPremiumUsage");

const jsonResponse = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

const makeFetch = (responses) => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const response = responses[Math.min(calls.length - 1, responses.length - 1)];
    if (typeof response === "function") return response(url, init);
    return response;
  };
  return { fetchImpl, calls };
};

// Fixed "now" so the month filter is deterministic: Dec 6, 2026.
const NOW_MS = Date.UTC(2026, 11, 6, 12, 0, 0);
const transcript = (created, audioDuration, status = "completed") => ({
  status,
  created,
  audio_duration: audioDuration,
});

test("monthUsageFromTranscripts counts only completed transcripts inside the month", () => {
  const usage = monthUsageFromTranscripts(
    [
      transcript("2026-12-01T10:00:00Z", 600),
      transcript("2026-11-30T23:59:59Z", 3600), // last month
      transcript("2026-12-02T08:00:00Z", 120, "error"), // failed: not charged
      transcript("2026-12-03T08:00:00Z", 60, "queued"), // not finished
      transcript("not-a-date", 90), // unusable timestamp
    ],
    NOW_MS
  );
  assert.deepEqual(usage, { monthSeconds: 600, transcriptCount: 1 });
});

test("mapScribeUsage reads character_count/limit and an optional reset", () => {
  assert.deepEqual(mapScribeUsage({ character_count: 1200, character_limit: 10000, next_character_count_reset_unix: 1735689600 }), {
    characterCount: 1200,
    characterLimit: 10000,
    resetUnix: 1735689600,
  });
  assert.equal(mapScribeUsage({ character_limit: 10000 }), null);
  assert.equal(mapScribeUsage(null), null);
});

test("AssemblyAI usage sums the transcript list and follows next_url", async () => {
  const { fetchImpl, calls } = makeFetch([
    jsonResponse(200, {
      transcripts: [transcript("2026-12-05T10:00:00Z", 1200)],
      page_details: { next_url: "https://api.assemblyai.com/v2/transcript?page=2" },
    }),
    // A page whose oldest item predates the month stops pagination: the
    // list sorts newest → oldest, so older pages hold nothing countable.
    jsonResponse(200, {
      transcripts: [
        transcript("2026-12-02T10:00:00Z", 600),
        transcript("2026-11-30T10:00:00Z", 3600),
      ],
      page_details: { next_url: "https://api.assemblyai.com/v2/transcript?page=3" },
    }),
    jsonResponse(200, { transcripts: [], page_details: {} }),
  ]);

  const result = await fetchAssemblyAiUsage("key", { fetchImpl, nowMs: NOW_MS });

  assert.equal(result.status, "ok");
  assert.equal(result.provider, "assemblyai");
  assert.deepEqual(result.usage, { kind: "assemblyai", monthSeconds: 1800, transcriptCount: 2 });
  assert.equal(calls.length, 2, "pagination stops once a page ends before the month");
  assert.equal(calls[0].url, "https://api.assemblyai.com/v2/transcript?limit=200&status=completed");
  // Batch API authenticates with the raw key, no Bearer prefix.
  assert.equal(calls[0].init.headers.authorization, "key");
});

test("AssemblyAI usage: 401 maps to auth_failed", async () => {
  const { fetchImpl } = makeFetch([jsonResponse(401, { error: "bad key" })]);
  const result = await fetchPremiumProviderUsage("assemblyai", "key", { fetchImpl, nowMs: NOW_MS });
  assert.deepEqual(result, { status: "failed", provider: "assemblyai", reason: "auth_failed" });
});

test("AssemblyAI usage: 429 maps to rate_limited", async () => {
  const { fetchImpl } = makeFetch([jsonResponse(429, { error: "slow down" })]);
  const result = await fetchPremiumProviderUsage("assemblyai", "key", { fetchImpl, nowMs: NOW_MS });
  assert.deepEqual(result, { status: "failed", provider: "assemblyai", reason: "rate_limited" });
});

test("AssemblyAI usage: a network error maps to unavailable", async () => {
  const { fetchImpl } = makeFetch([() => { throw new Error("ECONNREFUSED"); }]);
  const result = await fetchPremiumProviderUsage("assemblyai", "key", { fetchImpl, nowMs: NOW_MS });
  assert.deepEqual(result, { status: "failed", provider: "assemblyai", reason: "unavailable" });
});

test("Scribe usage reads the subscription endpoint with the xi-api-key header", async () => {
  const { fetchImpl, calls } = makeFetch([
    jsonResponse(200, { character_count: 2500, character_limit: 100000 }),
  ]);

  const result = await fetchScribeUsage("key", { fetchImpl });

  assert.equal(result.status, "ok");
  assert.equal(result.provider, "scribe");
  assert.deepEqual(result.usage, {
    kind: "scribe",
    characterCount: 2500,
    characterLimit: 100000,
    resetUnix: null,
  });
  assert.equal(calls[0].url, "https://api.elevenlabs.io/v1/user/subscription");
  assert.equal(calls[0].init.headers["xi-api-key"], "key");
});

test("Scribe usage: 401, 429 and network errors all map to failure reasons", async () => {
  const badKey = await fetchPremiumProviderUsage("scribe", "key", {
    fetchImpl: makeFetch([jsonResponse(401, { detail: "nope" })]).fetchImpl,
  });
  assert.deepEqual(badKey, { status: "failed", provider: "scribe", reason: "auth_failed" });

  const limited = await fetchPremiumProviderUsage("scribe", "key", {
    fetchImpl: makeFetch([jsonResponse(429, {})]).fetchImpl,
  });
  assert.deepEqual(limited, { status: "failed", provider: "scribe", reason: "rate_limited" });

  const down = await fetchPremiumProviderUsage("scribe", "key", {
    fetchImpl: makeFetch([() => { throw new Error("socket hang up"); }]).fetchImpl,
  });
  assert.deepEqual(down, { status: "failed", provider: "scribe", reason: "unavailable" });
});

test("Scribe usage: a body without usage fields fails as unavailable", async () => {
  const { fetchImpl } = makeFetch([jsonResponse(200, { tier: "finite" })]);
  const result = await fetchPremiumProviderUsage("scribe", "key", { fetchImpl });
  assert.deepEqual(result, { status: "failed", provider: "scribe", reason: "unavailable" });
});

test("TTL cache reuses a success within the window, keyed to the key", async () => {
  let reads = 0;
  const cache = createPremiumUsageMeterCache({ ttlMs: 5000, now: () => 1000 });
  const okResult = { status: "ok", provider: "assemblyai", usage: { kind: "assemblyai", monthSeconds: 1, transcriptCount: 1 } };
  const fetchUsage = () => {
    reads += 1;
    return okResult;
  };

  const first = await cache("assemblyai", "key-a", fetchUsage);
  const second = await cache("assemblyai", "key-a", fetchUsage);
  assert.equal(reads, 1);
  assert.equal(first, second);

  // A different key must not reuse the first key's read.
  await cache("assemblyai", "key-b", fetchUsage);
  assert.equal(reads, 2);

  // After the TTL lapses the next ask reaches the provider again.
  const later = createPremiumUsageMeterCache({ ttlMs: 5000, now: () => 7000 });
  await later("assemblyai", "key-a", fetchUsage);
  assert.equal(reads, 3);
});

test("TTL cache never reuses a failure and shares one in-flight read", async () => {
  let reads = 0;
  const cache = createPremiumUsageMeterCache({ ttlMs: 5000, now: () => 1000 });
  const failed = { status: "failed", provider: "scribe", reason: "unavailable" };
  const fetchUsage = () => {
    reads += 1;
    return failed;
  };

  await cache("scribe", "key", fetchUsage);
  await cache("scribe", "key", fetchUsage);
  assert.equal(reads, 2, "a failed read is not cached");

  // Two concurrent asks share the one fetch.
  reads = 0;
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const slow = () => {
    reads += 1;
    return pending.then(() => ({ status: "ok", provider: "scribe", usage: { kind: "scribe", characterCount: 0, characterLimit: 1, resetUnix: null } }));
  };
  const a = cache("scribe", "key2", slow);
  const b = cache("scribe", "key2", slow);
  release();
  await Promise.all([a, b]);
  assert.equal(reads, 1, "concurrent asks share one in-flight read");
});

test("IPC handler: key_missing for an unset key, unavailable for an unknown provider", async () => {
  const handler = createPremiumUsageIpcHandler({ environmentManager: {} });
  assert.deepEqual(await handler("assemblyai"), {
    status: "failed",
    provider: "assemblyai",
    reason: "key_missing",
  });
  assert.deepEqual(await handler("nope"), {
    status: "failed",
    provider: "nope",
    reason: "unavailable",
  });
});

test("IPC handler reads the key through the manifest accessor and never echoes it", async () => {
  let requested;
  const { fetchImpl, calls } = makeFetch([
    jsonResponse(200, { character_count: 10, character_limit: 100 }),
  ]);
  const handler = createPremiumUsageIpcHandler({
    environmentManager: {
      getElevenlabsKey: () => {
        requested = "asked";
        return "sekrit";
      },
    },
    cache: createPremiumUsageMeterCache({ ttlMs: 1, now: () => 0 }),
    fetchImpl,
  });

  const result = await handler("scribe");

  assert.equal(requested, "asked");
  assert.equal(result.status, "ok");
  assert.equal(calls[0].init.headers["xi-api-key"], "sekrit");
  // The result carries counts only — never the key value.
  assert.equal(JSON.stringify(result).includes("sekrit"), false);
});

test("fetchPremiumProviderUsage rejects an unknown provider directly", async () => {
  const result = await fetchPremiumProviderUsage("deepgram", "key");
  assert.deepEqual(result, { status: "failed", provider: "deepgram", reason: "unavailable" });
});

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

// The engine reads electron only for net.fetch; tests always inject their own
// fetch, so the stub just satisfies the require.
const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === "electron") {
    return { net: { fetch: async () => { throw new Error("net.fetch must not be reached in tests"); } } };
  }
  return originalLoad.call(this, request, parent, isMain);
};

const {
  POLL_INTERVAL_MS,
  PremiumTranscriptionError,
  mapAssemblyAiUtterances,
  resolveMeetingPremiumPlan,
  transcribeMeetingAudioPremium,
} = require("../../src/helpers/meetingPremiumTranscription");

const PROVIDER_ERROR_CODES = {
  ERROR: "PROVIDER_ERROR",
  KEY_MISSING: "API_KEY_MISSING",
  AUTH_FAILED: "PROVIDER_AUTH_FAILED",
  RATE_LIMITED: "PROVIDER_RATE_LIMITED",
  TIMEOUT: "PROVIDER_TIMEOUT",
};

// A recorded response sequence: each entry answers one fetch in order.
function makeFetch(responses) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const response = responses[Math.min(calls.length - 1, responses.length - 1)];
    if (typeof response === "function") return response(url, init);
    return response;
  };
  return { fetchImpl, calls };
}

const jsonResponse = (status, body, headers = new Headers()) => ({
  ok: status >= 200 && status < 300,
  status,
  headers,
  json: async () => body,
  text: async () => JSON.stringify(body),
});

const writePcm = (dir, bytes = 4800) => {
  const pcmPath = path.join(dir, `meeting-${Date.now()}-${Math.random()}.pcm`);
  fs.writeFileSync(pcmPath, Buffer.alloc(bytes, 1));
  return pcmPath;
};

test("premium plan resolves only the two provider choices", () => {
  assert.equal(resolveMeetingPremiumPlan(undefined), null);
  assert.equal(resolveMeetingPremiumPlan({}), null);
  assert.equal(resolveMeetingPremiumPlan({ meetingPremiumProvider: "off" }), null);
  assert.deepEqual(resolveMeetingPremiumPlan({ meetingPremiumProvider: "assemblyai" }), {
    provider: "assemblyai",
  });
  assert.deepEqual(resolveMeetingPremiumPlan({ meetingPremiumProvider: "scribe" }), {
    provider: "scribe",
  });
});

test("assemblyai batch uploads the wav, submits the model, and maps utterances", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "premium-aai-"));
  const pcmPath = writePcm(dir);
  const { fetchImpl, calls } = makeFetch([
    jsonResponse(200, { upload_url: "https://cdn.example.test/audio" }),
    jsonResponse(200, { id: "tr-1", status: "queued" }),
    jsonResponse(200, {
      status: "completed",
      text: "hello from the call",
      audio_duration: 12.5,
      speech_model_used: "assemblyai-stt-3-7",
      utterances: [
        { speaker: "A", start: 0, end: 6000, text: "hello", confidence: 0.9 },
        { speaker: "B", start: 6100, end: 12000, text: "from the call", confidence: 0.88 },
        // Blank rows never become segments.
        { speaker: "B", start: 12000, end: 12500, text: "   " },
      ],
    }),
  ]);

  const result = await transcribeMeetingAudioPremium({
    provider: "assemblyai",
    apiKey: "k1",
    pcmPath,
    recordingStartedAt: 1_000_000,
    fetchImpl,
  });

  // Upload: raw key, octet-stream, no Bearer prefix.
  assert.equal(calls[0].url, "https://api.assemblyai.com/v2/upload");
  assert.equal(calls[0].init.headers.authorization, "k1");
  assert.equal(calls[0].init.headers["content-type"], "application/octet-stream");
  // The PCM left as a 24 kHz WAV envelope, RIFF-headered.
  const uploaded = calls[0].init.body;
  assert.equal(uploaded.subarray(0, 4).toString(), "RIFF");

  // Submit: the flagged model and speaker labels.
  assert.equal(calls[1].url, "https://api.assemblyai.com/v2/transcript");
  const submitted = JSON.parse(calls[1].init.body);
  assert.equal(submitted.audio_url, "https://cdn.example.test/audio");
  assert.deepEqual(submitted.speech_models, ["assemblyai-stt-3-7"]);
  assert.equal(submitted.speaker_labels, true);

  // Poll: raw key on the GET.
  assert.equal(calls[2].url, "https://api.assemblyai.com/v2/transcript/tr-1");
  assert.equal(calls[2].init.headers.authorization, "k1");

  assert.equal(result.audioDurationSeconds, 12.5);
  assert.equal(result.model, "assemblyai-stt-3-7");
  assert.equal(result.segments.length, 2);
  assert.deepEqual(
    result.segments.map((segment) => ({
      text: segment.text,
      speaker: segment.speaker,
      source: segment.source,
      transcriptionSource: segment.transcriptionSource,
    })),
    [
      { text: "hello", speaker: "A", source: "system", transcriptionSource: "assemblyai" },
      { text: "from the call", speaker: "B", source: "system", transcriptionSource: "assemblyai" },
    ]
  );
  // ms offsets rebased onto the recording's wall-clock start.
  assert.equal(result.segments[0].timestamp, 1_000_000);
  assert.equal(result.segments[1].endTimestamp, 1_012_000);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("assemblyai timestamps pass through the capture clock when given one", async () => {
  const mapped = mapAssemblyAiUtterances(
    [{ speaker: "A", start: 1000, end: 2000, text: "hi" }],
    { recordingStartedAt: 5_000_000, toTimelineMs: (offsetMs) => offsetMs + 500 }
  );
  assert.equal(mapped[0].timestamp, 5_001_500);
  assert.equal(mapped[0].endTimestamp, 5_002_500);
});

test("assemblyai poll honors a 429's Retry-After and keeps polling", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "premium-429-"));
  const pcmPath = writePcm(dir);
  const waits = [];
  const { fetchImpl, calls } = makeFetch([
    jsonResponse(200, { upload_url: "https://cdn.example.test/audio" }),
    jsonResponse(200, { id: "tr-2", status: "queued" }),
    jsonResponse(429, { error: "rate limited" }, new Headers({ "retry-after": "7" })),
    jsonResponse(200, {
      status: "completed",
      audio_duration: 3,
      utterances: [{ speaker: "A", start: 0, end: 3000, text: "back" }],
    }),
  ]);
  const originalSetTimeout = global.setTimeout;
  global.setTimeout = (fn, ms) => {
    waits.push(ms);
    return originalSetTimeout(fn, 1);
  };
  try {
    const result = await transcribeMeetingAudioPremium({
      provider: "assemblyai",
      apiKey: "k1",
      pcmPath,
      fetchImpl,
    });
    assert.equal(result.segments[0].transcriptionSource, "assemblyai");
    assert.equal(waits.length, 2);
    assert.equal(waits[0], POLL_INTERVAL_MS);
    // The throttle keeps the doubled wait floor (2×5 s) even when Retry-After
    // suggests less — the 60 req/min budget outranks a short server hint.
    assert.equal(waits[1], 10000);
    assert.equal(calls.length, 4);
  } finally {
    global.setTimeout = originalSetTimeout;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("assemblyai poll gives up with a timeout error after the cap", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "premium-timeout-"));
  const pcmPath = writePcm(dir);
  const { fetchImpl } = makeFetch([
    jsonResponse(200, { upload_url: "https://cdn.example.test/audio" }),
    jsonResponse(200, { id: "tr-3", status: "queued" }),
    () => jsonResponse(200, { status: "processing" }),
  ]);
  await assert.rejects(
    transcribeMeetingAudioPremium({
      provider: "assemblyai",
      apiKey: "k1",
      pcmPath,
      fetchImpl,
      pollIntervalMs: 1,
      pollCapMs: 20,
    }),
    (error) => {
      assert.ok(error instanceof PremiumTranscriptionError);
      assert.equal(error.code, PROVIDER_ERROR_CODES.TIMEOUT);
      return true;
    }
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

test("assemblyai surfaces a provider error status and a bad key distinctly", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "premium-err-"));
  const pcmPath = writePcm(dir);
  const { fetchImpl } = makeFetch([
    jsonResponse(200, { upload_url: "https://cdn.example.test/audio" }),
    jsonResponse(200, { id: "tr-4", status: "queued" }),
    jsonResponse(200, { status: "error", error: "audio unreadable" }),
  ]);
  await assert.rejects(
    transcribeMeetingAudioPremium({ provider: "assemblyai", apiKey: "k1", pcmPath, fetchImpl }),
    (error) => {
      assert.ok(error instanceof PremiumTranscriptionError);
      assert.match(error.message, /audio unreadable/);
      return true;
    }
  );

  const rejected = makeFetch([jsonResponse(401, { error: "invalid key" })]);
  await assert.rejects(
    transcribeMeetingAudioPremium({
      provider: "assemblyai",
      apiKey: "k1",
      pcmPath,
      fetchImpl: rejected.fetchImpl,
    }),
    (error) => {
      assert.ok(error instanceof PremiumTranscriptionError);
      assert.equal(error.code, PROVIDER_ERROR_CODES.AUTH_FAILED);
      return true;
    }
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a missing key refuses before any request goes out", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "premium-key-"));
  const pcmPath = writePcm(dir);
  const { fetchImpl, calls } = makeFetch([]);
  await assert.rejects(
    transcribeMeetingAudioPremium({
      provider: "assemblyai",
      apiKey: "  ",
      pcmPath,
      fetchImpl,
    }),
    (error) => {
      assert.equal(error.code, PROVIDER_ERROR_CODES.KEY_MISSING);
      return true;
    }
  );
  assert.equal(calls.length, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("scribe maps grouped word segments from seconds to the epoch timeline", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "premium-scribe-"));
  const pcmPath = writePcm(dir);
  const { fetchImpl, calls } = makeFetch([
    jsonResponse(200, {
      text: "hi there. bye now",
      model: "scribe_v3",
      words: [
        { text: "hi", start: 0, end: 0.3, speaker_id: "A" },
        { text: " ", type: "spacing" },
        { text: "there.", start: 0.4, end: 1.0, speaker_id: "A" },
        { text: " ", type: "spacing" },
        { text: "bye", start: 2.0, end: 2.3, speaker_id: "B" },
        { text: " ", type: "spacing" },
        { text: "now", start: 2.4, end: 2.8, speaker_id: "B" },
      ],
    }),
  ]);

  const result = await transcribeMeetingAudioPremium({
    provider: "scribe",
    apiKey: "k2",
    pcmPath,
    recordingStartedAt: 2_000_000,
    fetchImpl,
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.elevenlabs.io/v1/speech-to-text");
  assert.deepEqual(calls[0].init.headers, { "xi-api-key": "k2" });
  const form = calls[0].init.body;
  assert.equal(form.get("model_id"), "scribe_v3");
  assert.equal(form.get("diarize"), "true");
  // Diarizing requests words implicitly, so no granularity field is sent.
  assert.equal(form.get("timestamps_granularity"), null);

  assert.equal(result.model, "scribe_v3");
  // Scribe's response carries no duration field; the last segment's end stands in.
  assert.equal(result.audioDurationSeconds, 2.8);
  assert.equal(result.segments.length, 2);
  assert.deepEqual(
    result.segments.map((segment) => ({
      text: segment.text,
      speaker: segment.speaker,
      transcriptionSource: segment.transcriptionSource,
    })),
    [
      { text: "hi there.", speaker: "A", transcriptionSource: "scribe" },
      { text: "bye now", speaker: "B", transcriptionSource: "scribe" },
    ]
  );
  // Seconds → epoch ms, rebased on the recording start.
  assert.equal(result.segments[0].timestamp, 2_000_000);
  assert.equal(result.segments[1].endTimestamp, 2_002_800);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("an unknown provider is refused, and non-pcm audio passes through untouched", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "premium-misc-"));
  const webmPath = path.join(dir, "meeting.webm");
  fs.writeFileSync(webmPath, Buffer.from("webm-bytes"));
  const { fetchImpl, calls } = makeFetch([]);
  await assert.rejects(
    transcribeMeetingAudioPremium({
      provider: "deepgram",
      apiKey: "k",
      pcmPath: webmPath,
      fetchImpl,
    }),
    (error) => {
      assert.match(error.message, /deepgram/);
      return true;
    }
  );
  assert.equal(calls.length, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

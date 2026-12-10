const test = require("node:test");
const assert = require("node:assert/strict");
const {
  transcribeWithDeepgram,
  DEEPGRAM_LISTEN_URL,
  DEFAULT_MODEL,
} = require("../../src/helpers/deepgramTranscription");

test("Deepgram listen posts Token auth and Nova-3 keyterms", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      text: async () =>
        JSON.stringify({
          results: {
            channels: [{ alternatives: [{ transcript: "  hello world  " }] }],
          },
          metadata: { duration: 1.25 },
        }),
    };
  };

  const result = await transcribeWithDeepgram({
    audioBuffer: Buffer.from("fake-audio"),
    model: "nova-3",
    fileName: "clip.wav",
    language: "en",
    apiKey: "dg-test-key",
    keyterms: ["Samma", "  ", "Nano"],
    fetchImpl,
  });

  assert.equal(result.text, "hello world");
  assert.equal(result.model, "nova-3");
  assert.equal(result.source, "deepgram");
  assert.equal(result.durationSec, 1.25);

  assert.equal(calls.length, 1);
  const { url, init } = calls[0];
  assert.ok(String(url).startsWith(DEEPGRAM_LISTEN_URL));
  const parsed = new URL(url);
  assert.equal(parsed.searchParams.get("model"), "nova-3");
  assert.equal(parsed.searchParams.get("language"), "en");
  assert.deepEqual(parsed.searchParams.getAll("keyterm"), ["Samma", "Nano"]);
  assert.equal(parsed.searchParams.getAll("keywords").length, 0);
  assert.equal(init.headers.Authorization, "Token dg-test-key");
  assert.equal(init.headers["Content-Type"], "audio/wav");
  assert.equal(init.redirect, "error");
});

test("Deepgram listen uses language=multi for auto on Nova-3", async () => {
  let seen;
  await transcribeWithDeepgram({
    audioBuffer: Buffer.from("x"),
    apiKey: "k",
    language: "auto",
    fetchImpl: async (url) => {
      seen = new URL(url);
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () =>
          JSON.stringify({ results: { channels: [{ alternatives: [{ transcript: "" }] }] } }),
      };
    },
  });
  assert.equal(seen.searchParams.get("language"), "multi");
  assert.equal(seen.searchParams.get("detect_language"), null);
  assert.equal(DEFAULT_MODEL, "nova-3");
});

test("Deepgram listen falls back to Nova-2 keywords for unsupported languages", async () => {
  let seen;
  await transcribeWithDeepgram({
    audioBuffer: Buffer.from("x"),
    model: "nova-3",
    language: "yo",
    apiKey: "k",
    keyterms: ["hello"],
    fetchImpl: async (url) => {
      seen = new URL(url);
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () =>
          JSON.stringify({ results: { channels: [{ alternatives: [{ transcript: "hi" }] }] } }),
      };
    },
  });
  assert.equal(seen.searchParams.get("model"), "nova-2");
  assert.equal(seen.searchParams.get("language"), "yo");
  assert.deepEqual(seen.searchParams.getAll("keywords"), ["hello"]);
  assert.equal(seen.searchParams.getAll("keyterm").length, 0);
});

test("Deepgram listen refuses a missing key before any request", async () => {
  await assert.rejects(
    () =>
      transcribeWithDeepgram({
        audioBuffer: Buffer.from("x"),
        apiKey: "  ",
        fetchImpl: async () => {
          throw new Error("fetch should not run");
        },
      }),
    (err) => err.code === "API_KEY_MISSING"
  );
});

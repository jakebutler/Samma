const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { OrukeetStreaming } = require("../../src/helpers/orukeetStreaming");
const { validateSession } = require("../../src/helpers/orukeetCloudSession");
const session = {
  baseUrl: "https://orukeet.gizmovoice.ai/preview/gemma12",
  websocketUrl: "wss://orukeet.gizmovoice.ai/preview/gemma12/v1/pipeline/stream",
  protocol: "orukeet.pipeline.v2",
  clientToken: "single.use.token",
  model: "orukeet-v0.1.0",
  cleanup: true,
  cleanupModel: "gemma-4-12b",
  requireAccountLimits: true,
  expiresIn: 60,
  singleUse: true,
};
const ready = {
  type: "ready",
  sample_rate: 16000,
  channels: 1,
  encoding: "pcm_s16le",
  max_seconds: 600,
  pipeline_protocol: 2,
  cleanup: true,
  account_limits: true,
};
const final = {
  type: "final",
  text: "Send invoice 128 to Orukeet.",
  raw_text: "um send invoice one twenty eight to aurakeet",
  cleanup_status: "complete",
  cleanup_receipt: "signed.proof",
};
function fixture(t, response = final) {
  let socket;
  const streaming = new OrukeetStreaming({
    timeoutMs: 100,
    createSocket(url, opts, protocols) {
      assert.equal(url, session.websocketUrl);
      assert.deepEqual(protocols, [session.protocol, "auth.single.use.token"]);
      assert.deepEqual(opts.headers, {});
      socket = new EventEmitter();
      socket.readyState = 1;
      socket.bufferedAmount = 0;
      socket.close = () => {};
      socket.terminate = () => {};
      socket.send = (data, cb) => {
        cb?.();
        if (typeof data === "string" && JSON.parse(data).type === "commit")
          queueMicrotask(() => socket.emit("message", JSON.stringify(response)));
      };
      queueMicrotask(() => socket.emit("message", JSON.stringify(ready)));
      return socket;
    },
  });
  t.after(() => streaming.disconnect());
  return streaming;
}
test(
  "pipeline cannot bypass account-limit handshake or spoof an arbitrary host",
  { timeout: 2500 },
  async (t) => {
    for (const update of [
      { baseUrl: "https://evil.test" },
      { cleanup: false },
      { requireAccountLimits: false },
      { cleanupModel: "gemma-4-31b" },
      { clientToken: "x".repeat(161) },
    ])
      assert.throws(() => validateSession({ ...session, ...update }, true));
    const streaming = fixture(t);
    await streaming.connect(validateSession(session, true));
    const other = new OrukeetStreaming();
    other.pipeline = true;
    other.requireAccountLimits = true;
    assert.throws(() => other.handleMessage({ ...ready, account_limits: false }), /account limits/);
  }
);
test(
  "malformed final cannot replace a recoverable raw transcript",
  { timeout: 2500 },
  async (t) => {
    const streaming = fixture(t, { ...final, raw_text: undefined });
    await streaming.connect(validateSession(session, true));
    streaming.sendAudio(Buffer.alloc(320));
    await assert.rejects(streaming.finalize(), /Invalid pipeline final/);
  }
);
test(
  "a cleanup that stalls, fails or drops after ASR settles with the raw transcript",
  { timeout: 2500 },
  async (t) => {
    for (const interrupt of [
      (streaming) => streaming.ws.emit("close"),
      (streaming) => streaming.handleMessage({ type: "error", code: "cleanup", message: "Down" }),
      (streaming) => streaming.fail(new Error("Orukeet final transcript timed out")),
    ]) {
      const streaming = fixture(t, { type: "transcript", text: final.raw_text });
      let errors = 0;
      let finals = 0;
      streaming.onError = () => errors++;
      streaming.onFinalTranscript = () => finals++;
      await streaming.connect(validateSession(session, true));
      streaming.sendAudio(Buffer.alloc(320));
      const pending = streaming.finalize();
      await new Promise((resolve) => setImmediate(resolve));
      interrupt(streaming);
      const result = await pending;
      assert.equal(result.text, final.raw_text);
      assert.ok(result.cleanupError);
      assert.equal(result.cleanupStatus, undefined);
      assert.deepEqual(result.cleanup, { status: "fallback" });
      assert.deepEqual([errors, finals], [0, 1]);
    }
  }
);

test("canceled recording never commits or emits a receipt", { timeout: 2500 }, async (t) => {
  const streaming = fixture(t);
  let receipts = 0;
  streaming.onUsageReceipt = () => receipts++;
  await streaming.connect(validateSession(session, true));
  streaming.sendAudio(Buffer.alloc(320));
  await streaming.disconnect();
  streaming.handleMessage(final);
  assert.equal(receipts, 0);
  assert.equal(streaming.result, null);
});

test(
  "pipeline handshake and final metadata reject malformed cleanup contracts promptly",
  { timeout: 2500 },
  async (t) => {
    for (const update of [
      { pipeline_protocol: 1 },
      { pipeline_protocol: undefined },
      { cleanup: false },
    ]) {
      const adapter = new OrukeetStreaming();
      adapter.pipeline = true;
      assert.throws(() => adapter.handleMessage({ ...ready, ...update }), /pipeline handshake/);
    }
    for (const update of [
      { cleanup_status: "unknown" },
      { cleanup_receipt: {} },
      { cleanup_receipt: "x".repeat(2049) },
    ]) {
      const adapter = fixture(t, { ...final, ...update });
      await adapter.connect(validateSession(session, true));
      adapter.sendAudio(Buffer.alloc(320));
      await assert.rejects(adapter.finalize(), /Invalid (pipeline final|cleanup receipt)/);
    }
  }
);

test("pipeline endpoint allowlist rejects a consistent lookalike or unlisted region", () => {
  for (const baseUrl of [
    "https://orukeet.gizmovoice.ai.attacker.test/preview/gemma12",
    "https://orukeet.gizmovoice.ai/regions/us-east1/gemma12",
    "https://orukeet.gizmovoice.ai/regions/us-west1/gemma31",
  ])
    assert.throws(
      () =>
        validateSession(
          {
            ...session,
            baseUrl,
            websocketUrl: `${baseUrl.replace("https:", "wss:")}/v1/pipeline/stream`,
          },
          true
        ),
      /Invalid/
    );
});

test("pipeline deadline allows ASR plus full cleanup queue budget, within hard cap", () => {
  const {
    MAX_FINAL_WAIT_MS,
    PIPELINE_CLEANUP_BUDGET_MS,
    PIPELINE_FINAL_MARGIN_MS,
  } = require("../../src/helpers/orukeetStreaming");
  for (const base of [7000, 25000]) {
    const adapter = new OrukeetStreaming({ finalTimeoutMs: () => base });
    adapter.pipeline = true;
    adapter.isConnected = true;
    adapter.audioBytesSent = 32000;
    adapter.sendControl = (_message, callback) => callback();
    const pending = adapter.finalize();
    assert.equal(
      adapter.finalTimer._idleTimeout,
      Math.min(MAX_FINAL_WAIT_MS, base + PIPELINE_CLEANUP_BUDGET_MS + PIPELINE_FINAL_MARGIN_MS)
    );
    adapter.finalResolve({});
    adapter.clearFinal();
    void pending;
  }
});

const plainSession = {
  baseUrl: "https://orukeet.gizmovoice.ai",
  websocketUrl: "wss://orukeet.gizmovoice.ai/v1/audio/transcriptions/stream",
  clientToken: "test.token",
  protocol: "orukeet.pcm.v1",
  model: "orukeet-v0.1.0",
  expiresIn: 60,
  singleUse: true,
};
test(
  "ASR arrival timing stays separate from cleanup and only real model work has attribution",
  { timeout: 2500 },
  async (t) => {
    for (const { extra, model } of [
      {
        extra: {
          cleanup_status: "complete",
          cleanup_method: "model",
          cleanup_model: "gemma-4-12b",
          cleanup_ms: 230,
          cleanup_input_tokens: 31,
          cleanup_output_tokens: 9,
        },
        model: "gemma-4-12b",
      },
      {
        extra: {
          cleanup_status: "complete",
          cleanup_method: "model",
          cleanup_model: "gemma-4-12B-it-qat",
          cleanup_ms: 230,
          cleanup_input_tokens: 31,
          cleanup_output_tokens: 9,
        },
        model: "gemma-4-12b",
      },
      {
        extra: {
          cleanup_status: "complete",
          cleanup_method: "passthrough",
          cleanup_model: "gemma-4-12B-it-qat",
        },
      },
      {
        extra: {
          cleanup_status: "fallback",
          cleanup_method: "model",
          cleanup_model: "gemma-4-12B-it-qat",
        },
      },
      {
        extra: {
          cleanup_status: "skipped",
          cleanup_method: "model",
          cleanup_model: "gemma-4-12b",
        },
      },
      {
        extra: {
          cleanup_status: "complete",
          cleanup_method: "model",
          cleanup_model: "untrusted",
        },
      },
    ]) {
      const adapter = fixture(t);
      await adapter.connect(validateSession(session, true));
      adapter.sendAudio(Buffer.alloc(320));
      adapter.sendControl = (_message, callback) => {
        callback();
        adapter.handleMessage({ type: "transcript", text: final.raw_text });
        setTimeout(() => adapter.handleMessage({ ...final, ...extra }), 20);
      };
      const result = await adapter.finalize();
      assert.ok(result.asrFinalMs < performance.now() - adapter.finalStartedAt - 10);
      assert.equal(result.cleanup.status, extra.cleanup_status);
      assert.equal(result.cleanup.model, model);
      assert.equal(result.cleanup.processingMs, extra.cleanup_ms);
      assert.equal(result.cleanup.inputTokens, extra.cleanup_input_tokens);
    }
  }
);

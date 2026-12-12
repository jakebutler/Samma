const { withDevicePolicy } = require("./harness/devicePolicy");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

const handlersModulePath = require.resolve("../../src/helpers/ipcHandlers");
const originalLoad = Module._load;

// Runs the registered Electron handlers with a real local WebSocket server.
// Only Electron, account state and the remote authorization response are stubbed.
const handlers = new Map();
const broadcasts = [];
const userDataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "orukeet-dictation-ipc-"));
let tokenState = { token: "account-a", generation: 1 };
const tokenListeners = new Set();
let backendResponse = async () => Response.json(cloudSession);
const cloudSession = {
  baseUrl: "https://orukeet.gizmovoice.ai",
  websocketUrl: "wss://orukeet.gizmovoice.ai/v1/audio/transcriptions/stream",
  clientToken: "test.token.signature",
  protocol: "orukeet.pcm.v1",
  model: "orukeet-v0.1.0",
  expiresIn: 60,
  singleUse: true,
};
const { once, EventEmitter } = require("node:events");
const { WebSocket, WebSocketServer } = require("ws");
const orukeetStreamingModule = require("../../src/helpers/orukeetStreaming");
const { OrukeetStreaming, MANAGED_STREAM_OPTIONS } = orukeetStreamingModule;
const AgentStreamRequestRegistry = require("../../src/helpers/agentStreamRequestRegistry");
let server,
  target,
  opened = 0;
let refuseCommit = false;
let commitCount = 0;
const messages = [];
const event = { sender: new EventEmitter() };
event.sender.send = (channel, text) => messages.push([channel, text]);
event.sender.id = 1;
const backendFetch = async (url, options) => {
  if (url.endsWith("/api/workspace-policy"))
    return Response.json({ data: { managed: false, policy: null, policyUpdatedAt: null } });
  assert.ok(
    [
      "https://api.openwhispr.test/api/stt/orukeet/session",
      "https://api.openwhispr.test/api/stt/orukeet/pipeline-session",
      "https://api.openwhispr.test/api/reason",
      "https://api.openwhispr.test/api/streaming-usage",
      "https://api.openwhispr.test/api/transcribe",
    ].includes(url)
  );
  assert.equal(options.headers.Authorization, "Bearer account-a");
  return backendResponse(url, options);
};
const managedOptions = {
  provider: "orukeet",
  mode: "samma",
  model: "orukeet-v0.1.0",
  baseUrl: "https://untrusted-renderer.test",
};

const electronStub = {
  app: {
    getPath: () => userDataDirectory,
    getName: () => "test",
    getVersion: () => "0.0.0",
    isPackaged: false,
    on: () => {},
    requestSingleInstanceLock: () => true,
  },
  ipcMain: {
    handle: (channel, fn) => handlers.set(channel, fn),
    on: (channel, fn) => handlers.set(channel, fn),
    removeHandler: () => {},
  },
  net: { fetch: backendFetch },
  BrowserWindow: class BrowserWindow {
    static getAllWindows() {
      return [];
    }
    static fromWebContents() {
      return null;
    }
  },
  shell: {},
  dialog: {},
  screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 0, height: 0 } }) },
  systemPreferences: { getMediaAccessStatus: () => "granted" },
  // Cloud uploads go through a dedicated session partition.
  session: {
    fromPartition: () => ({
      webRequest: { onBeforeSendHeaders: () => {} },
      fetch: backendFetch,
    }),
  },
  clipboard: {},
  nativeImage: {},
  globalShortcut: {},
  utilityProcess: {},
  MessageChannelMain: class {},
};

Module._load = function loadWithMocks(request, parent, isMain) {
  if (request === "electron") return electronStub;
  if (parent?.filename === handlersModulePath) {
    if (request === "./orukeetStreaming")
      return {
        ...orukeetStreamingModule,
        OrukeetStreaming: class extends OrukeetStreaming {
          constructor(options) {
            super({
              ...options,
              createSocket: (url, options, protocols) => {
                assert.equal(
                  url,
                  protocols?.[0] === "orukeet.pipeline.v2"
                    ? "wss://orukeet.gizmovoice.ai/preview/gemma12/v1/pipeline/stream"
                    : cloudSession.websocketUrl
                );
                assert.equal(
                  new Headers(options.headers).get("authorization"),
                  protocols ? null : "Bearer test-key"
                );
                opened++;
                return new WebSocket(`ws://127.0.0.1:${server.address().port}`, protocols, options);
              },
            });
          }
        },
      };
    if (request === "./tokenStore") {
      return {
        get: () => tokenState.token,
        getState: () => ({ ...tokenState }),
        subscribe: (fn) => {
          tokenListeners.add(fn);
          return () => tokenListeners.delete(fn);
        },
      };
    }
    if (request === "./windowBroadcast") {
      return { broadcastToWindows: (channel, data) => broadcasts.push([channel, data]) };
    }
  }
  return originalLoad.call(this, request, parent, isMain);
};

function anything() {
  return new Proxy(function () {}, {
    get: (target, property) => {
      if (property === Symbol.toPrimitive || property === "toString") return () => "";
      if (property === "then") return undefined;
      return anything();
    },
    apply: () => anything(),
  });
}

function buildFakeThis() {
  const target = {
    sessionId: "test-session",
    _dictationStreaming: null,
    _dictationConnectPromise: null,
    _dictationIdleTimer: null,
    _cloudTranscriptionRequests: new AgentStreamRequestRegistry(),
  };
  return new Proxy(target, {
    get: (value, property) => (property in value ? value[property] : anything()),
  });
}

test.before(async () => {
  process.env.SAMMA_API_URL = "https://api.openwhispr.test";
  server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  server.on("connection", (socket) => {
    socket.send(
      JSON.stringify({
        type: "ready",
        channels: 1,
        sample_rate: 16000,
        encoding: "pcm_s16le",
        max_seconds: 600,
        ...(socket.protocol === "orukeet.pipeline.v2"
          ? { pipeline_protocol: 2, cleanup: true, account_limits: true }
          : {}),
      })
    );
    let bytes = 0;
    socket.on("message", (data, binary) => {
      if (binary) bytes += data.length;
      else if (JSON.parse(data).type === "commit") {
        commitCount++;
        if (refuseCommit) {
          if (refuseCommit === "once") refuseCommit = false;
          socket.send(JSON.stringify({ type: "error", code: "capacity", retry_after_ms: 100 }));
          return;
        }
        socket.send(
          JSON.stringify({
            type: "language",
            language: "en",
            language_confidence: 0.99,
            language_supported_score: 0.995,
          })
        );
        socket.send(
          JSON.stringify({
            type: "final",
            text: `Recorded ${bytes} bytes`,
            model: "orukeet-v0.1.0",
            language: "en",
            language_confidence: 0.99,
            language_supported_score: 0.995,
            language_audio_seconds: 6,
          })
        );
      }
    });
  });
  delete require.cache[handlersModulePath];
  const IPCHandlers = require(handlersModulePath);
  const Ctor = IPCHandlers.default || IPCHandlers;
  target = buildFakeThis();
  Ctor.prototype.setupHandlers.call(withDevicePolicy(target));
  await target.refreshEffectivePolicy(event);
});

test.after(async () => {
  await handlers.get("dictation-realtime-stop")();
  for (const client of server.clients) client.terminate();
  await new Promise((resolve) => server.close(resolve));
  Module._load = originalLoad;
  fs.rmSync(userDataDirectory, { recursive: true, force: true });
});

test("managed Orukeet cannot start without a configured hosted service", async () => {
  const result = await handlers.get("dictation-realtime-start")(event, managedOptions);
  assert.equal(result.success, false);
});

test("self-hosted IPC still retries a capacity-refused commit without re-uploading", async (t) => {
  refuseCommit = "once";
  const before = commitCount;
  target.environmentManager = { getCustomTranscriptionKey: () => "test-key" };
  t.after(async () => {
    refuseCommit = false;
    delete target.environmentManager;
    await handlers.get("dictation-realtime-stop")();
  });

  const start = await handlers.get("dictation-realtime-start")(event, {
    ...managedOptions,
    mode: "byok",
    baseUrl: cloudSession.baseUrl,
  });
  assert.equal(start.success, true);
  assert.equal(target._dictationStreaming.livenessMs, null, "self-hosted servers are never pinged");
  handlers.get("dictation-realtime-send")(event, Buffer.alloc(640));
  const final = await handlers.get("dictation-realtime-finalize")();

  assert.equal(final.success, true);
  assert.equal(final.text, "Recorded 640 bytes");
  assert.equal(commitCount - before, 2);
});

const until = async (condition) => {
  for (let i = 0; i < 2000 && !condition(); i++) await new Promise(setImmediate);
  assert.ok(condition());
};
const selfHostedOptions = { ...managedOptions, mode: "byok", baseUrl: cloudSession.baseUrl };

test("self-hosted Orukeet: a start during a warmup still replaces that warmup", async (t) => {
  await handlers.get("dictation-realtime-stop")();
  target.environmentManager = { getCustomTranscriptionKey: () => "test-key" };
  t.after(async () => {
    delete target.environmentManager;
    await handlers.get("dictation-realtime-stop")();
  });
  const socketsBefore = opened;

  const warmup = handlers.get("dictation-realtime-warmup")(event, selfHostedOptions);
  await until(() => target._dictationConnectPromise);
  const warming = target._dictationStreaming;
  const start = await handlers.get("dictation-realtime-start")(event, selfHostedOptions);
  await warmup;

  assert.equal(start.success, true);
  assert.notEqual(target._dictationStreaming, warming);
  assert.equal(opened, socketsBefore + 2);
});

test("self-hosted Orukeet: a warmup still replaces a socket that carried audio", async (t) => {
  await handlers.get("dictation-realtime-stop")();
  target.environmentManager = { getCustomTranscriptionKey: () => "test-key" };
  t.after(async () => {
    delete target.environmentManager;
    await handlers.get("dictation-realtime-stop")();
  });

  await handlers.get("dictation-realtime-start")(event, selfHostedOptions);
  handlers.get("dictation-realtime-send")(event, Buffer.alloc(640));
  const used = target._dictationStreaming;
  const warmup = await handlers.get("dictation-realtime-warmup")(event, selfHostedOptions);

  assert.equal(warmup.alreadyWarm, undefined);
  assert.notEqual(target._dictationStreaming, used);
});

test("custom Orukeet excludes self-hosted headers; self-hosted mode includes them with one Bearer auth", async (t) => {
  const requests = [];
  const capture = (_socket, request) => requests.push(request);
  server.on("connection", capture);
  target.environmentManager = {
    getCustomTranscriptionKey: () => "test-key",
    getSelfHostedSttHeaders: () =>
      JSON.stringify({
        dictation: [
          { name: "X-API-Key", value: "self-hosted-only" },
          { name: "authorization", value: "must-not-override" },
        ],
        upload: [{ name: "X-Upload-Key", value: "upload-only" }],
      }),
  };
  t.after(async () => {
    server.off("connection", capture);
    delete target.environmentManager;
    await handlers.get("dictation-realtime-stop")();
  });
  for (const transcriptionMode of ["providers", "self-hosted"]) {
    await handlers.get("dictation-realtime-stop")();
    const result = await handlers.get("dictation-realtime-start")(event, {
      ...managedOptions,
      mode: "byok",
      baseUrl: cloudSession.baseUrl,
      transcriptionMode,
    });
    assert.equal(result.success, true);
    const request = requests.at(-1);
    assert.equal(
      request.headers["x-api-key"],
      transcriptionMode === "self-hosted" ? "self-hosted-only" : undefined
    );
    assert.equal(request.headers["x-upload-key"], undefined);
    assert.equal(request.headers.authorization, "Bearer test-key");
    assert.equal(
      request.rawHeaders.filter((value) => value.toLowerCase() === "authorization").length,
      1
    );
  }
});

test("self-hosted Orukeet: a warm custom socket is not reused once headers apply", async (t) => {
  const requests = [];
  const capture = (_socket, request) => requests.push(request);
  server.on("connection", capture);
  target.environmentManager = {
    getCustomTranscriptionKey: () => "test-key",
    getSelfHostedSttHeaders: () =>
      JSON.stringify({ dictation: [{ name: "X-API-Key", value: "self-hosted-only" }] }),
  };
  t.after(async () => {
    server.off("connection", capture);
    delete target.environmentManager;
    await handlers.get("dictation-realtime-stop")();
  });
  await handlers.get("dictation-realtime-stop")();
  const start = (transcriptionMode) =>
    handlers.get("dictation-realtime-start")(event, {
      ...managedOptions,
      mode: "byok",
      baseUrl: cloudSession.baseUrl,
      transcriptionMode,
    });
  assert.equal((await start("providers")).success, true);
  assert.equal((await start("self-hosted")).success, true);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].headers["x-api-key"], "self-hosted-only");
});

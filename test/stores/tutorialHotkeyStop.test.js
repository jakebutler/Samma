const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
  createRendererServer,
  installBrowserGlobals,
  installMicCaptureGlobals,
} = require("../lib/rendererTestHarness");

// Hotkey and pill both flush renderer PCM and send final settings to main.

function createElectronAPI() {
  const calls = { starts: 0, stops: 0, settings: [], startsWith: [] };
  const noopListener = () => () => {};
  const api = {
    checkScreenRecordingAccess: async () => ({ granted: true, needsRelaunch: false }),
    requestScreenRecordingAccess: async () => ({ granted: true, needsRelaunch: false }),
    tutorialCaptureClockSample: () => ({
      clockMs: Number(process.hrtime.bigint() / 1000000n),
      wallMs: Date.now(),
    }),
    tutorialSessionStart: async (settings) => {
      calls.startsWith.push(settings);
      calls.starts += 1;
      return { success: true, id: "session-1", startedAt: 1234 };
    },
    tutorialCaptureBegin: async () => ({ success: true, startedAt: Date.now() }),
    tutorialCaptureEnd: async () => ({ success: true }),
    tutorialSessionStop: async (id, settings) => {
      calls.settings.push(settings);
      calls.stops += 1;
      return { success: true, draftId: id };
    },
    tutorialSessionCapture: async () => ({ success: true }),
    onTutorialToggleRequested: noopListener,
    onTutorialClickFallback: noopListener,
  };
  return { api, calls };
}

async function loadStore(t, electronAPI) {
  installMicCaptureGlobals(t);
  installBrowserGlobals(t, {
    window: {
      electronAPI,
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      addEventListener: () => {},
      removeEventListener: () => {},
    },
  });
  const vite = await createRendererServer(t, {
    cachePrefix: "samma-tutorial-hotkey-stop-test-",
  });
  const store = await vite.ssrLoadModule("/stores/tutorialRecordingStore.ts");
  const settings = await vite.ssrLoadModule("/stores/settingsStore.ts");
  return { store, settings, vite };
}

async function startRecording(t) {
  const { api, calls } = createElectronAPI();
  const { store, settings } = await loadStore(t, api);
  // The user's generation settings, as the settings UI would have left them.
  settings.useSettingsStore.setState({
    noteFormattingMode: "local",
    noteFormattingModel: "test-local-llm",
    preferredLanguage: "de",
    whisperModel: "base.en",
  });
  const started = await store.useTutorialRecordingStore.getState().start();
  assert.equal(started, true, "session started");
  assert.equal(store.useTutorialRecordingStore.getState().status, "recording");
  return { store, calls };
}

test("a policy-denied local writer stays in both recording snapshots for recovery", async (t) => {
  const { managedPolicy } = require("../helpers/harness/policyFixtures");
  const { api, calls } = createElectronAPI();
  const { store, settings, vite } = await loadStore(t, api);
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  const writerModel = "qwen3.5-0.8b-q4_k_m";
  settings.useSettingsStore.setState({
    noteFormattingMode: "local",
    noteFormattingModel: writerModel,
    whisperModel: "base",
  });
  usePolicyStore.setState({
    status: "managed",
    appVersion: "1.12.3",
    policy: managedPolicy({ llm: { allowedModes: ["local"], allowedLocalModels: [] } }),
  });
  assert.equal(await store.useTutorialRecordingStore.getState().start(), true);
  await store.useTutorialRecordingStore.getState().stopAndGenerate();
  assert.equal(calls.startsWith[0].writerModel, writerModel);
  assert.equal(calls.settings[0].writerModel, writerModel);
});

test("a hotkey toggle sends the same durable Stop and settings as the pill", async (t) => {
  const { store, calls } = await startRecording(t);

  await store.useTutorialRecordingStore.getState().handleToggleRequested();

  assert.equal(calls.stops, 1, "main stopped the session exactly once");
  assert.equal(calls.settings.length, 1, "Stop supplied its final settings once");
  assert.deepEqual(calls.startsWith[0], calls.settings[0]);
  // Main receives the renderer's settings — the same
  // resolveTutorialSettings() payload the pill's stop button sends.
  assert.deepEqual(calls.settings[0], {
    writerModel: "test-local-llm",
    language: "de",
    whisperModel: "base.en",
  });
  // The status machine ran through the store's own transitions: the pill is
  // idle again, never stuck on "recording".
  assert.equal(store.useTutorialRecordingStore.getState().status, "idle");
  assert.equal(store.useTutorialRecordingStore.getState().sessionId, null);
});

test("a hotkey toggle from idle starts a session, and one mid-stop is a no-op", async (t) => {
  const { api, calls } = createElectronAPI();
  const { store } = await loadStore(t, api);

  await store.useTutorialRecordingStore.getState().handleToggleRequested();
  assert.equal(calls.starts, 1, "idle toggle starts");
  assert.equal(calls.stops, 0);
  assert.equal(store.useTutorialRecordingStore.getState().status, "recording");

  // "starting"/"stopping"/"generating" are neither idle nor recording: a
  // second press in flight must not double-stop or restart.
  store.useTutorialRecordingStore.setState({ status: "stopping" });
  await store.useTutorialRecordingStore.getState().handleToggleRequested();
  assert.equal(calls.stops, 0, "in-flight toggle does not stop again");
  assert.equal(calls.starts, 1, "in-flight toggle does not start again");
});

// The main-side half of the fix, pinned at source level: the Alt+Command+T
// slot must broadcast the toggle to the renderer and must not stop or
// generate in main (the same call-site pin style as
// meetingPremiumRegenerationWiring.test.js).
test("the tutorial hotkey slot broadcasts the toggle and never stops in main", () => {
  const source = fs.readFileSync(path.join(__dirname, "../../src/helpers/ipcHandlers.js"), "utf8");
  const slotAt = source.indexOf('hotkeyManager.registerSlot("tutorial", "Alt+Command+T"');
  assert.ok(slotAt > 0, "the tutorial toggle slot is registered");
  const slotBody = source.slice(slotAt, source.indexOf("});", slotAt));
  assert.match(
    slotBody,
    /broadcastToWindows\("tutorial-toggle-requested"/,
    "the slot hands the toggle to the renderer"
  );
  assert.doesNotMatch(
    slotBody,
    /_stopTutorialSession|_generateTutorial/,
    "the slot never stops or generates in main"
  );
});

function deferred() {
  let resolve;
  const promise = new Promise((done) => (resolve = done));
  return { promise, resolve };
}

test("Stop flushes real worklet tail and waits for audio IPC acknowledgements before main Stop", async (t) => {
  const vm = require("node:vm");
  const os = require("node:os");
  const sessionHelpers = require("../../src/helpers/tutorialSession");
  const { tutorialPcmWorkletSource } = require("../../src/utils/tutorialPcmWorklet.ts");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "samma-t1-renderer-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ack = deferred();
  const { api, calls } = createElectronAPI();
  const audioIds = [];
  const audioChunks = [];
  const frameClockOrigin = 85_000;
  let frameMs = 0;
  api.tutorialCaptureClockSample = () => ({
    clockMs: frameClockOrigin + frameMs,
    wallMs: Date.now(),
  });
  let session;
  let record;
  api.tutorialSessionStart = async () => {
    session = sessionHelpers.startTutorialSession({ audioPath: path.join(root, "narration.wav") });
    return { success: true, id: session.id, startedAt: session.startedAt };
  };
  api.tutorialSessionAudio = async (sessionId, pcm) => {
    audioIds.push(sessionId);
    audioChunks.push(pcm);
    sessionHelpers.appendSessionAudio(session, pcm);
    await ack.promise;
    return { success: true };
  };
  api.tutorialSessionStop = async (sessionId) => {
    assert.equal(sessionId, session.id);
    calls.stops++;
    record = await sessionHelpers.finishSession(session);
    calls.settings.push({});
    return { success: true, draftId: record.id };
  };
  const { store } = await loadStore(t, api);
  const nodes = [];
  globalThis.AudioWorkletNode = class {
    constructor(context) {
      this.context = context;
      this.port = { onmessage: null };
      let Processor;
      const port = this.port;
      vm.runInNewContext(tutorialPcmWorkletSource, {
        get currentTime() {
          return context.currentTime;
        },
        Date,
        AudioWorkletProcessor: class {
          constructor() {
            this.port = {
              postMessage: (data) => queueMicrotask(() => port.onmessage?.({ data })),
            };
          }
        },
        Int16Array,
        registerProcessor: (_name, implementation) => (Processor = implementation),
      });
      this.processor = new Processor();
      this.port.postMessage = (data) => this.processor.port.onmessage({ data });
      nodes.push(this);
    }
    connect(destination) {
      this.destination = destination;
    }
    disconnect() {}
  };
  const wallOrigin = Date.now();
  t.mock.method(Date, "now", () => wallOrigin + frameMs);
  await store.useTutorialRecordingStore.getState().start();
  assert.ok(nodes[0].destination, "worklet remains in the silent rendering graph");
  const oldId = session.id;
  const oldCallback = nodes[0].port.onmessage;
  nodes[0].processor.process([[new Float32Array(4800).fill(0.5)]]);
  frameMs = 300;
  nodes[0].context.currentTime = frameMs / 1000;
  nodes[0].processor.process([[new Float32Array(64).fill(-0.5)]]);
  const stopping = store.useTutorialRecordingStore.getState().stopAndGenerate();
  await store.useTutorialRecordingStore.getState().stopAndGenerate();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.stops, 0, "main Stop waits for audio IPC writes to acknowledge");
  assert.deepEqual(audioIds, [oldId, oldId]);
  assert.deepEqual(
    audioChunks.map(({ pcm, ...metadata }) => [pcm.byteLength, metadata]),
    [
      [9600, { capturedAtMs: wallOrigin, clockMs: frameClockOrigin }],
      [128, { capturedAtMs: wallOrigin + 300, clockMs: frameClockOrigin + 300 }],
    ],
    "the store sends each block and final tail with main's clock and strips the worklet frame time"
  );
  ack.resolve();
  await stopping;
  assert.equal(calls.stops, 1);
  assert.equal(calls.settings.length, 1);
  const wav = fs.readFileSync(record.audioPath);
  assert.equal(wav.length, 44 + 9600 + 128);
  assert.equal(wav.readUInt32LE(40), 9728);
  assert.equal(wav.readInt16LE(wav.length - 2), -16384);

  await store.useTutorialRecordingStore.getState().start();
  oldCallback({ data: new ArrayBuffer(16) });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(audioIds.length, 2, "late callback cannot append into the next session");
  await store.useTutorialRecordingStore.getState().stopAndGenerate();
});

test("mic startup failure aborts its own session instead of stopping/generating an empty recording", async (t) => {
  const { api, calls } = createElectronAPI();
  const aborted = [];
  api.tutorialSessionAbortStart = async (id) => {
    aborted.push(id);
    return { success: true };
  };
  const { store } = await loadStore(t, api);
  navigator.mediaDevices.getUserMedia = async () => {
    throw new Error("mic denied");
  };
  assert.equal(await store.useTutorialRecordingStore.getState().start(), false);
  assert.deepEqual(aborted, ["session-1"]);
  assert.equal(calls.stops, 0);
  assert.equal(calls.settings.length, 0);
  assert.equal(store.useTutorialRecordingStore.getState().sessionId, null);
  assert.equal(store.useTutorialRecordingStore.getState().error, "mic_unavailable");
});

test("permission gates preserve denied/relaunch behavior and request undecided access once", async (t) => {
  const { api, calls } = createElectronAPI();
  let requests = 0;
  api.requestScreenRecordingAccess = async () => {
    requests++;
    return { granted: true, needsRelaunch: false };
  };
  api.checkScreenRecordingAccess = async () => ({ granted: false, status: "denied" });
  const { store } = await loadStore(t, api);
  assert.equal(await store.useTutorialRecordingStore.getState().start(), false);
  assert.equal(requests, 0);
  assert.equal(calls.starts, 0);
  assert.equal(store.useTutorialRecordingStore.getState().error, "screen_recording");
  api.checkScreenRecordingAccess = async () => ({ granted: true, needsRelaunch: true });
  assert.equal(await store.useTutorialRecordingStore.getState().start(), false);
  assert.equal(requests, 0);
  assert.equal(calls.starts, 0);
  assert.equal(store.useTutorialRecordingStore.getState().error, "needs_relaunch");
  api.checkScreenRecordingAccess = async () => ({ granted: false, status: "not-determined" });
  assert.equal(await store.useTutorialRecordingStore.getState().start(), true);
  assert.equal(requests, 1);
  assert.equal(calls.starts, 1);
  await store.useTutorialRecordingStore.getState().stopAndGenerate();
});

test("capture failures and click fallback notices are scoped to the current recording", async (t) => {
  const { api } = createElectronAPI();
  let fallback;
  let captureFailed;
  api.onTutorialClickFallback = (callback) => (fallback = callback);
  api.onTutorialCaptureFailed = (callback) => (captureFailed = callback);
  api.tutorialSessionStart = async () => ({
    success: true,
    id: "session-1",
    startedAt: 1234,
    clickFallback: "unavailable",
  });
  const { store } = await loadStore(t, api);
  await store.useTutorialRecordingStore.getState().start();
  assert.equal(store.useTutorialRecordingStore.getState().clickFallback, "unavailable");
  fallback({ sessionId: "old-session", reason: "accessibility" });
  captureFailed({ sessionId: "old-session", reason: "capture_failed" });
  assert.equal(store.useTutorialRecordingStore.getState().clickFallback, "unavailable");
  assert.equal(store.useTutorialRecordingStore.getState().error, null);
  captureFailed({ sessionId: "session-1", reason: "capture_failed" });
  assert.equal(store.useTutorialRecordingStore.getState().screenshotsIncomplete, true);
  await store.useTutorialRecordingStore.getState().stopAndGenerate();
});

test("worklet setup failure releases the acquired microphone and aborts only its newly started session", async (t) => {
  const { api, calls } = createElectronAPI();
  const aborted = [];
  api.tutorialSessionAbortStart = async (id) => {
    aborted.push(id);
    return { success: true };
  };
  const { store } = await loadStore(t, api);
  let tracksStopped = 0;
  let contextsClosed = 0;
  navigator.mediaDevices.getUserMedia = async () => ({
    getTracks: () => [{ stop: () => tracksStopped++ }],
  });
  globalThis.AudioContext = class {
    constructor() {
      this.audioWorklet = {
        addModule: async () => {
          throw new Error("worklet unavailable");
        },
      };
    }
    async close() {
      contextsClosed++;
    }
  };
  assert.equal(await store.useTutorialRecordingStore.getState().start(), false);
  assert.equal(tracksStopped, 1);
  assert.equal(contextsClosed, 1);
  assert.deepEqual(aborted, ["session-1"]);
  assert.equal(calls.stops, 0);
  assert.equal(calls.settings.length, 0);
  assert.equal(store.useTutorialRecordingStore.getState().status, "idle");
});

test("a failed audio append reports incomplete narration and seals the received media once", async (t) => {
  const { api, calls } = createElectronAPI();
  api.tutorialSessionAudio = async () => ({ success: false });
  const { store } = await loadStore(t, api);
  const Worklet = globalThis.AudioWorkletNode;
  let node;
  globalThis.AudioWorkletNode = class extends Worklet {
    constructor(...args) {
      super(...args);
      node = this;
    }
  };
  const get = store.useTutorialRecordingStore.getState;
  await get().start();
  node.port.onmessage({ data: new ArrayBuffer(128) });
  await get().stopAndGenerate();
  assert.equal(calls.settings.length, 1);
  assert.equal(get().narrationIncomplete, true);
});

test("a rejected start recovers; Retry save uses the stopped ID", async (t) => {
  const { api, calls } = createElectronAPI();
  const start = api.tutorialSessionStart;
  api.tutorialSessionStart = () => Promise.reject(Error("disk"));
  const { store } = await loadStore(t, api);
  const get = store.useTutorialRecordingStore.getState;
  assert.equal(await get().start(), false);
  assert.equal(get().status, "idle");
  api.tutorialSessionStart = start;
  assert.equal(await get().start(), true);
  const stop = api.tutorialSessionStop;
  api.tutorialSessionStop = () => Promise.reject(Error("disk"));
  await get().stopAndGenerate();
  assert.equal(get().status, "saveFailed");
  assert.equal(get().sessionId, "session-1");
  assert.equal(calls.settings.length, 0);
  api.tutorialSessionStop = (id, settings) => {
    assert.equal(id, "session-1");
    return stop(id, settings);
  };
  await get().stopAndGenerate();
  assert.equal(get().status, "idle");
  assert.equal(calls.settings.length, 1);
});

test("a fresh renderer attaches to a failed seal and confirms abandon against the displayed ID", async (t) => {
  const { api } = createElectronAPI();
  const calls = [];
  api.tutorialSessionStatus = async () => ({
    success: true,
    state: "saveFailed",
    sessionId: "held",
    startedAt: 100,
    canRetrySave: true,
    clickFallback: "unavailable",
    screenshotsIncomplete: true,
    ownsCapture: false,
  });
  api.tutorialSessionAbandon = async (r) => {
    calls.push(r);
    return { success: true };
  };
  const { store } = await loadStore(t, api);
  store.bindTutorialRecorder();
  await new Promise((done) => setImmediate(done));
  const get = store.useTutorialRecordingStore.getState;
  assert.equal(get().status, "saveFailed");
  assert.equal(get().clickFallback, "unavailable");
  assert.equal(get().screenshotsIncomplete, true);
  await get().abandon("old");
  assert.deepEqual(calls, []);
  await get().abandon("held");
  assert.deepEqual(calls, [{ sessionId: "held" }]);
  assert.equal(get().status, "idle");
});

test("quit flush uses the Stop barrier and Retry save resends the original final snapshot", async (t) => {
  const { api, calls } = createElectronAPI();
  let flush;
  api.onTutorialFlushRequested = (cb) => {
    flush = cb;
    return () => {};
  };
  let fail = true;
  api.tutorialSessionStop = async (id, settings) => {
    calls.settings.push(settings);
    return fail ? { success: false, code: "stop_save_failed" } : { success: true, draftId: id };
  };
  const { store, settings } = await loadStore(t, api);
  const get = store.useTutorialRecordingStore.getState;
  await get().start();
  settings.useSettingsStore.setState({ whisperModel: "first", preferredLanguage: "de" });
  flush({ sessionId: "session-1" });
  await new Promise((done) => setImmediate(done));
  assert.equal(get().status, "saveFailed");
  assert.equal(get().savedDraftId, null);
  settings.useSettingsStore.setState({ whisperModel: "second", preferredLanguage: "fr" });
  fail = false;
  await get().stopAndGenerate();
  assert.equal(get().savedDraftId, "session-1");
  assert.equal(calls.settings[0].whisperModel, "first");
  assert.deepEqual(calls.settings[0], calls.settings[1]);
});

test("draft list invalidations refetch; scope changes clear old rows and reject delayed replies; a failed load stays actionable", async (t) => {
  let invalidation, scope;
  const replies = [];
  const { api } = createElectronAPI();
  api.tutorialDraftList = () => {
    const reply = Promise.withResolvers();
    replies.push(reply);
    return reply.promise;
  };
  api.onTutorialDraftsChanged = (cb) => {
    invalidation = cb;
    return () => {
      invalidation = null;
    };
  };
  api.onDatabaseAccountScopeChanged = (cb) => {
    scope = cb;
    return () => {
      scope = null;
    };
  };
  installBrowserGlobals(t, { window: { electronAPI: api } });
  const vite = await createRendererServer(t, { cachePrefix: "samma-tutorial-draft-list-" });
  const { useTutorialDraftStore, observeTutorialDrafts } = await vite.ssrLoadModule(
    "/stores/tutorialDraftStore.ts"
  );
  const close = observeTutorialDrafts(),
    get = useTutorialDraftStore.getState;
  const tick = () => new Promise((done) => setImmediate(done));
  replies[0].resolve({ success: true, drafts: [{ id: "first" }] });
  await tick();
  assert.deepEqual(get().drafts, [{ id: "first" }]);
  invalidation();
  scope({ accountId: "second" });
  assert.equal(get().drafts, null);
  replies[1].resolve({ success: true, drafts: [{ id: "stale" }] });
  await tick();
  assert.equal(get().drafts, null);
  replies[2].resolve({ success: false, code: "note_save_failed" });
  await tick();
  assert.equal(get().error, "note_save_failed");
  assert.equal(get().drafts, null);
  const retry = get().refresh();
  replies[3].resolve({ success: true, drafts: [] });
  await retry;
  assert.equal(get().error, null);
  assert.deepEqual(get().drafts, []);
  close();
  assert.equal(scope, null);
  assert.equal(invalidation, null);
});

test("Retry save keeps independent audio and screenshot warnings until dismissed", async (t) => {
  const { api, calls } = createElectronAPI();
  api.tutorialSessionAudio = async () => ({ success: false });
  api.tutorialSessionCapture = async () => ({ success: false });
  const { store } = await loadStore(t, api);
  const Worklet = globalThis.AudioWorkletNode;
  let node;
  globalThis.AudioWorkletNode = class extends Worklet {
    constructor(...args) {
      super(...args);
      node = this;
    }
  };
  const get = store.useTutorialRecordingStore.getState;
  await get().start();
  node.port.onmessage({ data: new ArrayBuffer(128) });
  await get().capture("manual");
  const stop = api.tutorialSessionStop;
  api.tutorialSessionStop = async () => ({ success: false });
  await get().stopAndGenerate();
  assert.equal(get().status, "saveFailed");
  api.tutorialSessionStop = stop;
  await get().stopAndGenerate();
  assert.equal(calls.stops, 1);
  assert.equal(get().status, "idle");
  assert.equal(get().error, null);
  assert.equal(get().narrationIncomplete, true);
  assert.equal(get().screenshotsIncomplete, true);
  get().dismissNotices();
  assert.equal(get().narrationIncomplete, false);
  assert.equal(get().screenshotsIncomplete, false);
});

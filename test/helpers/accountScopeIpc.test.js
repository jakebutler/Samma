const { withDevicePolicy } = require("./harness/devicePolicy");
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

const handlersModulePath = require.resolve("../../src/helpers/ipcHandlers");
const originalLoad = Module._load;

// Registers the real handler closures against a fake `this` (the scaffolding
// from windowIpcSenders.test.js) with the bearer state under test control
// and the binding file in a temporary userData directory, so the scope
// handlers run against the real accountScopeBinding.
const handlers = new Map();
const eventHandlers = new Map();
const broadcasts = [];
const userDataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "account-scope-ipc-"));
let tokenState = { token: null, generation: 0 };
const autoUpdater = { checkForUpdates: async () => null };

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
    on: (channel, fn) => eventHandlers.set(channel, fn),
    removeHandler: () => {},
  },
  net: {
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ data: { managed: false, policy: null, policyUpdatedAt: null } }),
      text: async () => "{}",
    }),
  },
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
  session: { fromPartition: () => ({}) },
  clipboard: {},
  nativeImage: {},
  globalShortcut: {},
  utilityProcess: {},
  MessageChannelMain: class {},
};

Module._load = function loadWithMocks(request, parent, isMain) {
  if (request === "electron") return electronStub;
  if (request === "electron-updater") return { autoUpdater };
  if (parent?.filename === handlersModulePath) {
    // Keep every cleanup target inside this harness's temporary userData.
    if (request === "os") return { ...os, homedir: () => userDataDirectory };
    if (request === "./autoStart") return { setAutoStartEnabled() {} };
    if (request === "./modelDirUtils") {
      return { getModelsDirForService: () => path.join(userDataDirectory, "models") };
    }
    if (request === "./modelManagerBridge") {
      return { default: { deleteAllModels: async () => {} } };
    }
    if (request === "./onnxWorkerClient") return { stop: async () => {} };
    if (request === "./tokenStore") {
      return {
        get: () => tokenState.token,
        getState: () => ({ ...tokenState }),
        clear: () => {
          tokenState = { token: null, generation: tokenState.generation + 1 };
          handleAuthTokenChange(tokenState);
          return { success: true, ...tokenState };
        },
        subscribe: () => () => {},
      };
    }
    if (request === "./windowBroadcast") {
      return {
        broadcastToWindows: (channel, data) => {
          if (channel !== "effective-policy-changed") broadcasts.push([channel, data]);
        },
      };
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

// Each call with the binding file as it stood then: a connect must be stopped
// only once the scope it ran under is gone.
const connectorCalls = [];
const connectorManager = {
  accountChanged: () => connectorCalls.push(["accountChanged", readBinding()?.accountId ?? null]),
  notifyStatusChanged: async () => connectorCalls.push(["notifyStatusChanged"]),
};

function readBinding() {
  return require("../../src/helpers/accountScopeBinding").read();
}

const databaseScopes = [];
// The scope in force at each default-folder seeding: it must have moved first.
const seededScopes = [];
const databaseManager = new Proxy(
  {
    activeAccountId: null,
    // This fixture represents an open, migrated DB with no pending erasures
    // or orphan publications. Scope validation still runs in the real handlers.
    tutorialDatabaseReady: true,
    pendingTutorialCaptureWarning: () => null,
    db: {
      open: true,
      prepare: () => ({ all: () => [] }),
    },
    setActiveAccountId(accountId) {
      this.activeAccountId = accountId;
      databaseScopes.push(accountId);
    },
    ensureAccountDefaultFolders: () => seededScopes.push(databaseScopes.at(-1)),
  },
  { get: (value, property) => (property in value ? value[property] : anything()) }
);

function buildFakeThis() {
  const target = {
    sessionId: "test-session",
    windowManager: new Proxy(
      { controlPanelWindow: null, mainWindow: null },
      { get: (value, property) => (property in value ? value[property] : anything()) }
    ),
    connectorManager,
    databaseManager,
    _meetingMicStreaming: null,
    _meetingSystemStreaming: null,
    _activeEnterpriseAudioMeeting: false,
  };
  return new Proxy(target, {
    get: (value, property) => (property in value ? value[property] : anything()),
  });
}

let fakeThis;
let handleAuthTokenChange;

test.before(() => {
  delete require.cache[handlersModulePath];
  const IPCHandlers = require(handlersModulePath);
  const Ctor = IPCHandlers.default || IPCHandlers;
  fakeThis = buildFakeThis();
  Ctor.prototype.setupHandlers.call(withDevicePolicy(fakeThis));
  handleAuthTokenChange = (state) => {
    tokenState = { ...state };
    return Ctor.prototype._handleAuthTokenChange.call(fakeThis, state);
  };
});

test.after(async () => {
  try {
    await Promise.all([fakeThis.metaActivation?.running, fakeThis.productEvents?.running]);
    assert.equal(
      fakeThis._productRequests.size,
      0,
      "no foreground or background operation is left pending"
    );
  } finally {
    fakeThis.metaActivation?.dispose?.();
    fakeThis.productEvents?.dispose?.();
    Module._load = originalLoad;
    fs.rmSync(userDataDirectory, { recursive: true, force: true });
  }
});

test("a sandboxed preload reads the same monotonic clock as main capture", () => {
  let api;
  require("node:vm").runInNewContext(fs.readFileSync(require.resolve("../../preload"), "utf8"), {
    process: { sandboxed: true },
    require: (name) => {
      assert.equal(name, "electron");
      return {
        contextBridge: { exposeInMainWorld: (_name, exposed) => (api = exposed) },
        ipcRenderer: {
          sendSync(channel) {
            if (channel === "model-registry-initial") return undefined;
            const event = {};
            eventHandlers.get(channel)(event);
            return event.returnValue;
          },
        },
      };
    },
  });
  const clock = require("../../src/helpers/tutorialCaptureClock");
  const beforeWall = Date.now();
  const before = clock.nowMs();
  const { clockMs: stamp, wallMs } = api.tutorialCaptureClockSample();
  assert.ok(Number.isSafeInteger(wallMs) && beforeWall <= wallMs && wallMs <= Date.now());
  const after = clock.nowMs();
  assert.ok(Number.isSafeInteger(stamp) && before <= stamp && stamp <= after);
});

test("Linux capture IPC and screenshot admission count suspend time", async (t) => {
  const tutorial = require("../../src/helpers/tutorialSession");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tutorial-linux-clock-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "linux" });
  t.after(() => Object.defineProperty(process, "platform", platform));
  let uptime = 12.34;
  t.mock.method(os, "uptime", () => uptime);
  t.mock.method(process.hrtime, "bigint", () => 12340000000n);
  const sample = () => {
    const event = {};
    eventHandlers.get("tutorial-capture-clock-sample")(event);
    return event.returnValue.clockMs;
  };
  const session = tutorial.startTutorialSession({ audioPath: path.join(dir, "narration.wav") });
  const start = sample();
  uptime += 60; // The machine slept for a minute. CLOCK_MONOTONIC stood still.
  const wake = sample();
  tutorial.appendSessionAudio(session, {
    pcm: Buffer.alloc(3200),
    capturedAtMs: Date.now(),
    clockMs: wake,
  });
  uptime += 0.05;
  await tutorial.captureSessionScreenshot(session, { source: "manual" }, async () => ({}));
  const { events } = await tutorial.finishSession(session);
  assert.equal(wake - start, 60_000);
  assert.deepEqual(
    events.map(({ clockMs, t }) => [clockMs, t]),
    [[wake + 50, 50]]
  );
});

const getScope = () => handlers.get("get-active-account-scope")();
const setScope = (accountId, generation) =>
  handlers.get("set-active-account-scope")({}, accountId, generation);

test("a legacy account cannot replace the local database scope", async () => {
  assert.deepEqual(await setScope("old-account", 0), { success: false });
  assert.deepEqual(await setScope(null, 0), { success: true });
  assert.equal(await getScope(), null);
  assert.equal(databaseManager.activeAccountId, null);
});

test("only the allocating renderer can cancel empty mic setup", async (t) => {
  const recorder = fakeThis.tutorialRecorder;
  t.mock.method(recorder, "access", () => ({ granted: true }));
  const sender = new EventEmitter();
  const other = new EventEmitter();
  const settings = { whisperModel: "base", writerModel: null, language: null };
  const call = (channel, payload, from = sender) =>
    handlers.get(channel)({ sender: from }, payload);
  const { id } = await call("tutorial-session-start", { settings });
  assert.ok(id);
  assert.equal(
    (await call("tutorial-session-abort-start", { sessionId: id }, other)).success,
    false
  );
  assert.equal((await call("tutorial-session-abort-start", { sessionId: id })).success, true);
  assert.equal((await call("tutorial-session-status")).state, "idle");
  assert.deepEqual((await call("tutorial-draft-list")).drafts, []);
  const next = await call("tutorial-session-start", { settings });
  assert.equal(next.success, true);
  assert.equal((await call("tutorial-session-abort-start", { sessionId: next.id })).success, true);
});

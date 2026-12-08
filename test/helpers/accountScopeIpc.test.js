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

test("no scope is readable before a session has been validated", async () => {
  tokenState = { token: "token-a", generation: 1 };
  assert.equal(await getScope(), null);
  assert.deepEqual(await handlers.get("tutorial-draft-list")(), {
    success: false,
    code: "not_found",
  });
});

test("a validated scope is readable back and broadcast to every window", async () => {
  tokenState = { token: "token-a", generation: 1 };
  broadcasts.length = 0;
  assert.deepEqual(await setScope("account-a", 1), { success: true });
  assert.deepEqual(await getScope(), { accountId: "account-a", authGeneration: 1 });
  assert.deepEqual(broadcasts, [
    ["tutorial-drafts-changed", undefined],
    ["active-account-scope-changed", { accountId: "account-a", authGeneration: 1 }],
  ]);
});

test("a rotated bearer hides the scope until the session is validated again", async () => {
  tokenState = { token: "token-b", generation: 2 };
  assert.equal(await getScope(), null);
  assert.deepEqual(await handlers.get("tutorial-draft-list")(), {
    success: false,
    code: "not_found",
  });
  await setScope("account-a", 2);
  assert.deepEqual(await handlers.get("tutorial-draft-list")(), { success: true, drafts: [] });
  assert.deepEqual(await getScope(), { accountId: "account-a", authGeneration: 2 });
});

test("a rejected scope request changes nothing and broadcasts nothing", async () => {
  tokenState = { token: "token-b", generation: 3 };
  broadcasts.length = 0;
  const result = await setScope("account-b", 2);
  assert.equal(result.success, false);
  assert.equal(result.code, "AUTH_CONTEXT_CHANGED");
  assert.deepEqual(broadcasts, []);
});

test("a validated sign-out clears the scope and broadcasts the clearing", async () => {
  tokenState = { token: null, generation: 4 };
  broadcasts.length = 0;
  assert.deepEqual(await setScope(null, 4), { success: true });
  assert.equal(await getScope(), null);
  assert.deepEqual(broadcasts, [
    ["tutorial-drafts-changed", undefined],
    ["active-account-scope-changed", null],
  ]);
});

test("a scope change stops connects another account started, after the scope moves", async () => {
  tokenState = { token: "token-c", generation: 5 };
  connectorCalls.length = 0;
  await setScope("account-c", 5);
  await setScope(null, 5);
  assert.deepEqual(connectorCalls, [
    ["accountChanged", "account-c"],
    ["notifyStatusChanged"],
    ["accountChanged", null],
    ["notifyStatusChanged"],
  ]);
});

test("a sign-out in main stops connects without waiting for the renderer", async () => {
  tokenState = { token: "token-d", generation: 6 };
  await setScope("account-d", 6);
  connectorCalls.length = 0;

  // A rotated token isn't another account: connects keep running.
  handleAuthTokenChange({ generation: 7, token: "token-e" });
  assert.deepEqual(connectorCalls, [["notifyStatusChanged"]]);

  connectorCalls.length = 0;
  databaseScopes.length = 0;
  seededScopes.length = 0;
  broadcasts.length = 0;
  handleAuthTokenChange({ generation: 8, token: null });
  assert.deepEqual(connectorCalls, [["accountChanged", null], ["notifyStatusChanged"]]);
  assert.equal(readBinding(), null);
  assert.deepEqual(databaseScopes, [null]);
  assert.deepEqual(seededScopes, [null]);
  assert.deepEqual(broadcasts, [
    ["tutorial-drafts-changed", undefined],
    ["active-account-scope-changed", null],
    ["auth-token-state-changed", { generation: 8, hasToken: false }],
  ]);
});

// Spies on what a scope pass does beyond moving the scope: the claims, the flushes and the
// connector reset. Main's database follows the scope it is given.
function watchScopeWork(t) {
  const work = [];
  const spied = {
    setActiveAccountId: (accountId) => {
      databaseScopes.push(accountId);
      databaseManager.activeAccountId = accountId;
    },
    claimSignedOutLocalRows: () => work.push("claimSignedOutLocalRows"),
    claimLegacyRowsOfOnlyAccount: () => work.push("claimLegacyRowsOfOnlyAccount"),
  };
  const originals = Object.fromEntries(
    ["setActiveAccountId", "claimSignedOutLocalRows", "claimLegacyRowsOfOnlyAccount"].map(
      (name) => [name, Object.getOwnPropertyDescriptor(databaseManager, name)]
    )
  );
  const originalAccount = databaseManager.activeAccountId;
  const originalThis = {
    _claimSignedOutPrivateNotes: fakeThis._claimSignedOutPrivateNotes,
    metaActivation: fakeThis.metaActivation,
    productEvents: fakeThis.productEvents,
  };
  Object.assign(databaseManager, spied);
  fakeThis._claimSignedOutPrivateNotes = () => work.push("claimSignedOutPrivateNotes");
  fakeThis.metaActivation = { flush: async () => work.push("metaActivation.flush") };
  fakeThis.productEvents = { flush: async () => work.push("productEvents.flush") };
  t.after(() => {
    for (const [name, descriptor] of Object.entries(originals)) {
      if (descriptor) Object.defineProperty(databaseManager, name, descriptor);
      else delete databaseManager[name];
    }
    databaseManager.activeAccountId = originalAccount;
    Object.assign(fakeThis, originalThis);
  });
  const reset = () => {
    work.length = 0;
    broadcasts.length = 0;
    connectorCalls.length = 0;
  };
  return { work, reset };
}

const FULL_PASS = [
  "claimSignedOutLocalRows",
  "claimLegacyRowsOfOnlyAccount",
  "claimSignedOutPrivateNotes",
  "metaActivation.flush",
  "productEvents.flush",
];

test("a scope main already applied is taken again without claims, broadcasts or flushes", async (t) => {
  const { work, reset } = watchScopeWork(t);
  // A relaunch: main restored the account before any window asked.
  tokenState = { token: "repeat-token", generation: 50 };
  databaseManager.activeAccountId = "repeat-account";

  reset();
  assert.deepEqual(await setScope("repeat-account", 50), { success: true });
  // The first pass of this process runs everything, legacy claims included.
  assert.deepEqual(work, FULL_PASS);
  assert.deepEqual(broadcasts, [
    ["tutorial-drafts-changed", undefined],
    ["active-account-scope-changed", { accountId: "repeat-account", authGeneration: 50 }],
  ]);

  reset();
  for (let i = 0; i < 5; i++) {
    assert.deepEqual(await setScope("repeat-account", 50), { success: true });
  }
  // Windows re-ask when a broadcast lands; a repeat that broadcast would feed itself.
  assert.deepEqual(work, []);
  assert.deepEqual(broadcasts, []);
  assert.deepEqual(connectorCalls, []);
  assert.deepEqual(await getScope(), { accountId: "repeat-account", authGeneration: 50 });

  // A rotated bearer is a new scope for the same account.
  tokenState = { token: "repeat-token-rotated", generation: 51 };
  reset();
  await setScope("repeat-account", 51);
  assert.deepEqual(work, FULL_PASS);
  assert.deepEqual(broadcasts, [
    ["tutorial-drafts-changed", undefined],
    ["active-account-scope-changed", { accountId: "repeat-account", authGeneration: 51 }],
  ]);
});

test("a repeated sign-out is taken once, and an account after it runs every claim", async (t) => {
  const { work, reset } = watchScopeWork(t);
  tokenState = { token: "signed-in-token", generation: 60 };
  await setScope("leaving-account", 60);

  // Main clears the account itself; the renderer's sign-out pass follows.
  handleAuthTokenChange({ token: null, generation: 61 });
  tokenState = { token: null, generation: 61 };
  reset();
  await setScope(null, 61);
  assert.deepEqual(work, FULL_PASS);
  assert.deepEqual(broadcasts, [["active-account-scope-changed", null]]);

  reset();
  await setScope(null, 61);
  await setScope(null, 61);
  assert.deepEqual(work, []);
  assert.deepEqual(broadcasts, []);

  // The next sign-in claims what was written signed out, even with the generation unchanged
  // since the sign-out pass.
  tokenState = { token: "next-token", generation: 62 };
  reset();
  await setScope("next-account", 62);
  assert.deepEqual(work, FULL_PASS);
  assert.deepEqual(databaseManager.activeAccountId, "next-account");
});

test("a repeat runs in full once anything else moved main's account or binding", async (t) => {
  const { work, reset } = watchScopeWork(t);
  tokenState = { token: "moved-token", generation: 70 };
  await setScope("moved-account", 70);

  // The database's account was moved by another path.
  databaseManager.activeAccountId = null;
  reset();
  await setScope("moved-account", 70);
  assert.deepEqual(work, FULL_PASS);
  assert.equal(databaseManager.activeAccountId, "moved-account");

  // The binding no longer vouches for this bearer.
  require("../../src/helpers/accountScopeBinding").clear();
  reset();
  await setScope("moved-account", 70);
  assert.deepEqual(work, FULL_PASS);
  assert.deepEqual(await getScope(), { accountId: "moved-account", authGeneration: 70 });
});

test("a failed private-note claim can retry before the scope becomes a no-op", async (t) => {
  const { reset } = watchScopeWork(t);
  const IPCHandlers = require(handlersModulePath);
  const Ctor = IPCHandlers.default || IPCHandlers;
  fakeThis._claimSignedOutPrivateNotes = () =>
    Ctor.prototype._claimSignedOutPrivateNotes.call(fakeThis);
  const originalClaim = Object.getOwnPropertyDescriptor(
    databaseManager,
    "claimSignedOutPrivateNotes"
  );
  t.after(() => {
    if (originalClaim) {
      Object.defineProperty(databaseManager, "claimSignedOutPrivateNotes", originalClaim);
    } else delete databaseManager.claimSignedOutPrivateNotes;
  });
  let attempts = 0;
  let claimed = false;
  databaseManager.claimSignedOutPrivateNotes = () => {
    attempts += 1;
    if (attempts === 1) throw new Error("temporary claim failure");
    claimed = true;
    return { notes: 1, folders: 0 };
  };
  tokenState = { token: "claim-retry-token", generation: 80 };

  assert.deepEqual(await setScope("claim-retry-account", 80), { success: true });
  assert.equal(claimed, false);
  assert.deepEqual(await getScope(), { accountId: "claim-retry-account", authGeneration: 80 });

  await setScope("claim-retry-account", 80);
  assert.equal(claimed, true, "the next scope request retries the failed claim");
  assert.equal(attempts, 2);

  reset();
  await setScope("claim-retry-account", 80);
  assert.equal(attempts, 2);
  assert.deepEqual(broadcasts, []);
  assert.deepEqual(connectorCalls, []);
});

test("meeting prompt retirement precedes scope mutation and skips a true no-op", async () => {
  tokenState = { token: "meeting-test-token", generation: 20 };
  const originalManager = fakeThis.windowManager;
  const calls = [];
  fakeThis.windowManager = {
    retireMeetingNotificationScope: () => calls.push(databaseManager.activeAccountId),
  };
  databaseManager.activeAccountId = "old-account";
  await setScope("meeting-account", 20);
  assert.deepEqual(calls, ["old-account"]);
  databaseManager.activeAccountId = "meeting-account";
  await setScope("meeting-account", 20);
  assert.deepEqual(calls, ["old-account"]);
  handleAuthTokenChange({ token: "rotated", generation: 21 });
  assert.deepEqual(calls, ["old-account", "meeting-account"]);
  handleAuthTokenChange({ token: null, generation: 22 });
  assert.deepEqual(calls, ["old-account", "meeting-account", "meeting-account"]);
  fakeThis.windowManager = originalManager;
});

test("a sign-out or account switch stops the meeting as an account change, not a policy refusal", async (t) => {
  const originalStop = fakeThis._stopMeetingForPolicy;
  const reasons = [];
  fakeThis._stopMeetingForPolicy = (reason) => reasons.push(reason);
  t.after(() => {
    fakeThis._stopMeetingForPolicy = originalStop;
  });
  tokenState = { token: "switch-token", generation: 40 };
  databaseManager.activeAccountId = "first-account";
  await setScope("second-account", 40);
  handleAuthTokenChange({ token: "rotated", generation: 41 });
  handleAuthTokenChange({ token: null, generation: 42 });
  assert.deepEqual(reasons, ["accountChanged", "accountChanged"]);
});

test("activation storage failure cannot prevent clearing the local bearer", async () => {
  const manager = fakeThis.metaActivation;
  fakeThis.metaActivation = {
    close: async () => {
      throw new Error("disk full");
    },
  };
  tokenState = { token: "must-clear", generation: 30 };
  try {
    const result = await handlers.get("auth-clear-session")({ sender: {} });
    assert.equal(result.success, true);
    assert.equal(tokenState.token, null);
    assert.equal(tokenState.generation, 31);
  } finally {
    fakeThis.metaActivation = manager;
  }
});

// Restores what an updater test changes on the fake handler `this`.
function restoreUpdaterState(t) {
  const previous = {
    updateManager: fakeThis.updateManager,
    databaseManager: fakeThis.databaseManager,
    windowManager: fakeThis.windowManager,
    metaActivation: fakeThis.metaActivation,
    productEvents: fakeThis.productEvents,
  };
  const previousTokenState = tokenState;
  t.after(() => {
    fakeThis.updateManager.cleanup();
    Object.assign(fakeThis, previous);
    tokenState = previousTokenState;
  });
}

function scopedDatabase(activeAccountId) {
  return new Proxy(
    {
      activeAccountId,
      setActiveAccountId(accountId) {
        this.activeAccountId = accountId;
      },
    },
    { get: (value, property) => (property in value ? value[property] : anything()) }
  );
}

// Skip native updater setup; an AppImage keeps policy checks supported on Linux.
function createUpdater() {
  const previousEnvironment = process.env.NODE_ENV;
  const previousAppImage = process.env.APPIMAGE;
  try {
    process.env.NODE_ENV = "development";
    if (process.platform === "linux") process.env.APPIMAGE = "/tmp/Samma.AppImage";
    const UpdateManager = require("../../src/updater");
    return new UpdateManager({ getPolicy: (options) => fakeThis.getUpdatePolicy(options) });
  } finally {
    if (previousEnvironment === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousEnvironment;
    if (previousAppImage === undefined) delete process.env.APPIMAGE;
    else process.env.APPIMAGE = previousAppImage;
  }
}

const TEST_API_URL = "https://api.openwhispr.test";

function useTestApi(t) {
  const previousApiUrl = process.env.SAMMA_API_URL;
  process.env.SAMMA_API_URL = TEST_API_URL;
  t.after(() => {
    if (previousApiUrl === undefined) delete process.env.SAMMA_API_URL;
    else process.env.SAMMA_API_URL = previousApiUrl;
  });
}

async function signOutUpdater(t, generation) {
  restoreUpdaterState(t);
  tokenState = { token: `sign-out-token-${generation}`, generation };
  fakeThis.databaseManager = scopedDatabase("departing-account");
  const win = {
    isDestroyed: () => false,
    webContents: { session: { cookies: { get: async () => [] } } },
  };
  fakeThis.windowManager = { controlPanelWindow: win, retireMeetingNotificationScope() {} };
  // Setting the fixture's signed-in scope starts collectors and a policy read.
  // Keep that setup work separate from the sign-out behavior under test.
  fakeThis.metaActivation = { flush: async () => {}, close: async () => {} };
  fakeThis.productEvents = { flush: async () => {} };
  await setScope("departing-account", generation);
  await fakeThis.refreshEffectivePolicy();
  fakeThis.updateManager = createUpdater();
  fakeThis.updateManager.updatePolicy({
    success: true,
    managed: true,
    policy: { updates: { mode: "it_managed" } },
  });
  return { manager: fakeThis.updateManager, win };
}

test("local sign-out restores guest updater readiness without a server or renderer response", async (t) => {
  useTestApi(t);
  const { manager } = await signOutUpdater(t, 100);
  const requests = [];
  t.mock.method(electronStub.net, "fetch", async (url, init) => {
    requests.push({ url, headers: init.headers, tokenState: { ...tokenState } });
    throw new Error("offline");
  });
  const result = await handlers.get("auth-clear-session")({ sender: {} });
  await new Promise(setImmediate);

  assert.equal(result.success, true);
  assert.equal(readBinding(), null);
  assert.equal(fakeThis.databaseManager.activeAccountId, null);
  assert.equal((await manager.getUpdateStatus()).policyReady, true);
  assert.equal((await manager.getUpdateStatus()).updateMode, "user_choice");
  assert.deepEqual(requests, []);
});

test("Stop and its first generation survive bearer renewal while new requests stay scoped", async (t) => {
  tokenState = { token: "recording-token", generation: 100 };
  await setScope("recording-owner", 100);
  const recorder = fakeThis.tutorialRecorder;
  const drafts = fakeThis.tutorialDrafts;
  const shot = Promise.withResolvers();
  const transcribing = Promise.withResolvers();
  const speech = Promise.withResolvers();
  const sender = new EventEmitter();
  const other = new EventEmitter();
  const settings = { whisperModel: "base", writerModel: null, language: null };
  const call = (channel, payload, from = sender) =>
    handlers.get(channel)({ sender: from }, payload);
  const absent = { success: false, code: "not_found" };
  let publications = 0;
  t.mock.method(recorder, "access", () => ({ granted: true }));
  t.mock.method(recorder.listener, "start", () => {});
  t.mock.method(recorder.listener, "stop", () => {});
  t.mock.method(recorder, "capture", async ({ filePath }) => {
    await shot.promise;
    fs.writeFileSync(filePath, "synthetic pixels");
    return { filePath };
  });
  t.mock.method(drafts, "lookupPublication", () =>
    publications ? { state: "live", noteId: 37 } : { state: "absent" }
  );
  const generate = t.mock.method(drafts, "generate", async (ctx) => {
    transcribing.resolve();
    await speech.promise;
    ctx.checkpointTranscript({ text: "A", segments: [], basicMarkdown: "A" });
    ctx.checkpointOutput({ markdown: "A", images: [], resultKind: "basic" });
  });
  t.mock.method(drafts, "publish", (ctx) => {
    assert.equal(drafts.getOwner(), "recording-owner");
    ctx.assertCurrent();
    publications++;
    return { noteId: 37, resultKind: "basic" };
  });

  const { id } = await call("tutorial-session-start", { settings });
  const session = { sessionId: id };
  const run = { draftId: id, mode: "retry" };
  assert.equal((await call("tutorial-capture-begin", session)).success, true);
  await call("tutorial-session-audio", { ...session, pcmChunk: Buffer.alloc(10) });
  const capture = call("tutorial-session-capture", { ...session, source: "manual" });
  const stop = call("tutorial-session-stop", { ...session, settings });
  handleAuthTokenChange({ token: "rotated-recording-token", generation: 101 });
  assert.deepEqual(await call("tutorial-session-status"), absent);
  assert.deepEqual(await call("tutorial-session-stop", { ...session, settings }, other), absent);
  shot.resolve();
  assert.equal((await capture).success, true);
  assert.deepEqual(await stop, { success: true, draftId: id });
  assert.equal(drafts.storage.manifest(id).audioBytes, 54);
  assert.equal(drafts.storage.manifest(id).events.length, 1);
  assert.deepEqual(await call("tutorial-session-stop", { ...session, settings }), absent);
  assert.deepEqual(await call("tutorial-draft-list"), absent);
  assert.deepEqual(await call("tutorial-draft-run", run), absent);
  assert.deepEqual(await call("tutorial-draft-discard", { draftId: id }), absent);
  assert.equal(generate.mock.callCount(), 0);
  assert.deepEqual(
    await call("tutorial-draft-run", { ...run, ownerAccountId: "recording-owner" }),
    { success: false, code: "invalid_request" }
  );

  broadcasts.length = 0;
  await setScope("recording-owner", 101);
  assert.ok(broadcasts.some(([name]) => name === "tutorial-drafts-changed"));
  await transcribing.promise;
  const joined = call("tutorial-draft-run", run);
  handleAuthTokenChange({ token: "rotated-during-generation", generation: 102 });
  speech.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(publications, 0);
  assert.equal(drafts.storage.manifest(id).ownerAccountId, "recording-owner");
  assert.deepEqual(await call("tutorial-draft-run", run), absent);
  assert.equal((await setScope("recording-owner", 101)).success, false);
  assert.equal(publications, 0);
  await setScope("recording-owner", 102);
  assert.deepEqual(await joined, { success: true, noteId: 37, resultKind: "basic" });
  assert.equal(generate.mock.callCount(), 1);
  assert.equal(publications, 1);

  handleAuthTokenChange({ token: "other-token", generation: 103 });
  await setScope("another-owner", 103);
  assert.deepEqual(await call("tutorial-session-stop", { ...session, settings }), absent);
  handleAuthTokenChange({ token: null, generation: 104 });
  assert.deepEqual(await call("tutorial-session-stop", { ...session, settings }), absent);

  const record = async () => {
    const { id } = await call("tutorial-session-start", { settings });
    await call("tutorial-capture-begin", { sessionId: id });
    return id;
  };
  const guestId = await record();
  handleAuthTokenChange({ token: "unbound", generation: 105 });
  assert.deepEqual(
    await call("tutorial-session-audio", { sessionId: guestId, pcmChunk: Buffer.alloc(8) }),
    absent
  );
  await recorder.live.pending;
  assert.equal(drafts.storage.manifest(guestId).ownerAccountId, null);
  assert.equal(drafts.storage.manifest(guestId).recordingInterrupted, true);

  await setScope("recording-owner", 105);
  const oldId = await record();
  handleAuthTokenChange({ token: "first-unbound", generation: 106 });
  handleAuthTokenChange({ token: "second-unbound", generation: 107 });
  assert.deepEqual(await call("tutorial-session-stop", { sessionId: oldId, settings }), absent);
  await recorder.live.pending;
  await setScope("recording-owner", 107);
  assert.equal(drafts.storage.manifest(oldId).recordingInterrupted, true);
  assert.equal(generate.mock.callCount(), 1);
});

test("only the allocating renderer can cancel empty mic setup during token renewal", async (t) => {
  tokenState = { token: "mic-start", generation: 110 };
  await setScope("mic-owner", 110);
  const recorder = fakeThis.tutorialRecorder;
  t.mock.method(recorder, "access", () => ({ granted: true }));
  const sender = new EventEmitter();
  const other = new EventEmitter();
  const settings = { whisperModel: "base", writerModel: null, language: null };
  const call = (channel, payload, from = sender) =>
    handlers.get(channel)({ sender: from }, payload);
  const { id } = await call("tutorial-session-start", { settings });
  assert.ok(id);
  handleAuthTokenChange({ token: "renewed-mic-start", generation: 111 });
  assert.equal((await call("tutorial-capture-begin", { sessionId: id })).code, "not_found");
  assert.equal(
    (await call("tutorial-session-abort-start", { sessionId: id }, other)).success,
    false
  );
  assert.equal((await call("tutorial-session-abort-start", { sessionId: id })).success, true);
  await setScope("mic-owner", 111);
  assert.equal((await call("tutorial-session-status")).state, "idle");
  assert.deepEqual((await call("tutorial-draft-list")).drafts, []);
  const next = await call("tutorial-session-start", { settings });
  assert.equal(next.success, true);
  assert.equal((await call("tutorial-session-abort-start", { sessionId: next.id })).success, true);
});

test("capture warnings during bearer renewal belong only to the original recording", async (t) => {
  tokenState = { token: "shots-bound", generation: 120 };
  await setScope("shots-owner", 120);
  const recorder = fakeThis.tutorialRecorder;
  const drafts = fakeThis.tutorialDrafts;
  const sender = new EventEmitter();
  const other = new EventEmitter();
  const settings = { whisperModel: "base", writerModel: null, language: null };
  const call = (channel, payload, from = sender) =>
    handlers.get(channel)({ sender: from }, payload);
  let listener;
  t.mock.method(drafts, "lookupPublication", () => ({ state: "absent" }));
  t.mock.method(recorder, "access", () => ({ granted: true }));
  t.mock.method(recorder.listener, "start", (callbacks) => {
    listener = callbacks;
  });
  t.mock.method(recorder.listener, "stop", () => {});
  const capture = t.mock.method(recorder, "capture", async ({ filePath }) => {
    fs.writeFileSync(filePath, "synthetic frame");
    return { filePath };
  });
  const notify = t.mock.method(recorder, "notify", () => {});
  const { id } = await call("tutorial-session-start", { settings });
  const request = { sessionId: id, source: "manual" };
  await call("tutorial-capture-begin", { sessionId: id });
  await call("tutorial-session-audio", { sessionId: id, pcmChunk: Buffer.alloc(64) });
  handleAuthTokenChange({ token: "shots-pending", generation: 121 });
  const absent = { success: false, code: "not_found" };
  assert.deepEqual(await call("tutorial-session-capture", request, other), absent);
  await setScope("shots-owner", 121);
  assert.equal(!!(await call("tutorial-session-status")).screenshotsIncomplete, false);

  handleAuthTokenChange({ token: "shots-pending-again", generation: 122 });
  assert.deepEqual(await listener.capture(Date.now()), absent);
  assert.deepEqual(await recorder.shot(id, "manual"), absent); // main's manual hotkey
  listener.onFallback("unavailable");
  assert.deepEqual(await call("tutorial-session-status"), absent);
  assert.equal(capture.mock.callCount(), 0);
  assert.equal(notify.mock.callCount(), 0);
  await setScope("shots-owner", 122);
  const status = await call("tutorial-session-status");
  assert.equal(status.clickFallback, "unavailable");
  assert.equal(status.screenshotsIncomplete, true);
  assert.equal((await call("tutorial-session-capture", request)).success, true);

  handleAuthTokenChange({ token: "shots-switching", generation: 123 });
  await setScope("different-shots-owner", 123);
  await recorder.live?.pending;
  listener.onFallback("accessibility");
  assert.equal((await listener.capture(Date.now())).success, false);
  assert.equal((await call("tutorial-session-status")).state, "idle");
  assert.deepEqual((await call("tutorial-draft-list")).drafts, []);
  assert.equal(notify.mock.callCount(), 0);
  const manifest = drafts.storage.manifest(id);
  assert.equal(manifest.ownerAccountId, "shots-owner");
  assert.equal(manifest.screenshotsIncomplete, true);
  assert.equal(manifest.events.length, 1);
  handleAuthTokenChange({ token: "shots-returning", generation: 124 });
  await setScope("shots-owner", 124);
  assert.equal(
    (await call("tutorial-draft-list")).drafts.find((draft) => draft.id === id)
      .screenshotsIncomplete,
    true
  );
});

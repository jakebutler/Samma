const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

const handlersModulePath = require.resolve("../../src/helpers/ipcHandlers");
const originalLoad = Module._load;

// Registers the real handler closures against a mocked ipcMain (the
// scaffolding from accountScopeIpc.test.js), so the test exercises the actual
// setupHandlers registration pass. The local-only note-recording contract was
// introduced when the fork removed OpenWhispr Cloud (PR #1): upstream fetched
// the managed streaming-provider list from the cloud; Gransper answers with an
// empty provider list and the renderer falls through to local transcription.
// Nothing else pins this registration — a future trim or an aborted setup
// pass would leave the renderer invoking a channel no handler answers.
const handlers = new Map();
const eventHandlers = new Map();
const userDataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "note-recording-config-"));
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
  if (parent?.filename.endsWith("/affiliateLinks.js") && request === "./tokenStore") {
    return { getState: () => ({ generation: 0 }) };
  }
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
        get: () => null,
        getState: () => ({ token: null, generation: 0 }),
        clear: () => ({ success: true, token: null, generation: 0 }),
        subscribe: () => () => {},
      };
    }
    if (request === "./windowBroadcast") {
      return { broadcastToWindows: () => {} };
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

const { withDevicePolicy } = require("./harness/devicePolicy");

let fakeThis;

test.before(() => {
  delete require.cache[handlersModulePath];
  const IPCHandlers = require(handlersModulePath);
  const Ctor = IPCHandlers.default || IPCHandlers;
  fakeThis = new Proxy(
    {
      sessionId: "test-session",
      windowManager: new Proxy(
        { controlPanelWindow: null, mainWindow: null },
        { get: (value, property) => (property in value ? value[property] : anything()) }
      ),
      databaseManager: new Proxy(
        { activeAccountId: null },
        { get: (value, property) => (property in value ? value[property] : anything()) }
      ),
      connectorManager: anything(),
      _meetingMicStreaming: null,
      _meetingSystemStreaming: null,
      _activeEnterpriseAudioMeeting: false,
    },
    { get: (value, property) => (property in value ? value[property] : anything()) }
  );
  Ctor.prototype.setupHandlers.call(withDevicePolicy(fakeThis));
});

test.after(() => {
  Module._load = originalLoad;
  fs.rmSync(userDataDirectory, { recursive: true, force: true });
});

test("the note-recording config handler registers during setup", () => {
  const handler = handlers.get("get-note-recording-config");
  assert.equal(typeof handler, "function", "the renderer invokes this channel on startup and on focus");
});

test("the note-recording config answer is the local-only shape", async () => {
  const handler = handlers.get("get-note-recording-config");
  assert.deepEqual(await handler({}, {}), { success: true, providers: [] });
});

test("the sibling stt config handler keeps its local-only answer", async () => {
  const handler = handlers.get("get-stt-config");
  assert.equal(typeof handler, "function");
  assert.deepEqual(await handler({}, {}), { success: true, managed: false });
});

test("the preload bridge invokes the channel the main process registers", () => {
  const preload = fs.readFileSync(path.join(__dirname, "../../preload.js"), "utf8");
  assert.match(
    preload,
    /getNoteRecordingConfig:\s*\(\)\s*=>\s*ipcRenderer\.invoke\("get-note-recording-config"\)/,
    "a bridge name or channel string that drifts registers one thing and invokes another"
  );
});

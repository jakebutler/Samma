const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { managedPolicy } = require("./harness/policyFixtures");
const { deferred } = require("./harness/deferred");
const { withDevicePolicy } = require("./harness/devicePolicy");

const handlersModulePath = require.resolve("../../src/helpers/ipcHandlers");
const originalLoad = Module._load;
const userDataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "local-model-wiring-"));
process.env.SAMMA_API_URL = "https://api.openwhispr.test";

// The policy manager keeps its own clock; this moves it past its freshness
// window and attempt throttle without waiting for them.
const realNow = Date.now;
let clockOffset = 0;
Date.now = () => realNow() + clockOffset;
const advanceClock = (milliseconds) => {
  clockOffset += milliseconds;
};
// Past the fifteen minutes an unmanaged verdict stays fresh.
const SIXTEEN_MINUTES = 16 * 60 * 1000;

// The real constructor wiring (_initLocalModelPolicy), token and scope handlers,
// main policy lookup, policy manager, cache and binding file. Only the network,
// the token store and the native servers are stand-ins.
const handlers = new Map();
let tokenState = { token: null, generation: 0 };
let policyFetch = async () => {
  throw new Error("offline");
};
const fetchedHeaders = [];

const electronStub = {
  app: {
    getPath: () => userDataDirectory,
    getName: () => "test",
    getVersion: () => "1.11.1",
    isPackaged: false,
    on: () => {},
    requestSingleInstanceLock: () => true,
  },
  ipcMain: {
    handle: (channel, fn) => handlers.set(channel, fn),
    on: () => {},
    removeHandler: () => {},
  },
  net: {
    fetch: (url, init) => {
      if (String(url).endsWith("/api/workspace-policy")) {
        fetchedHeaders.push(init.headers);
        return policyFetch(init);
      }
      return Promise.resolve(new Response("{}", { status: 200 }));
    },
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
  if (parent?.filename === handlersModulePath) {
    if (request === "./tokenStore") {
      return {
        get: () => tokenState.token,
        getState: () => ({ ...tokenState }),
        subscribe: () => () => {},
      };
    }
    if (request === "./windowBroadcast") return { broadcastToWindows: () => {} };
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

const settle = async () => {
  for (let turn = 0; turn < 8; turn++) await new Promise((done) => setImmediate(done));
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status });
}
const unmanaged = () => json({ data: { managed: false, policy: null, policyUpdatedAt: null } });
const managed = (allowedLocalModels, updatedAt = "2026-11-02T00:00:00.000Z") =>
  json({
    data: {
      managed: true,
      policyUpdatedAt: updatedAt,
      policy: managedPolicy({
        transcription: { allowedModes: ["local"], allowedLocalModels },
        llm: { allowedModes: ["local"], allowedLocalModels },
      }),
    },
  });

const LLM_MODEL = "qwen3.5-0.8b-q4_k_m";

function nativeServer() {
  return {
    stops: 0,
    isRemote: false,
    async stop() {
      this.stops++;
      this.modelPath = null;
      this.modelName = null;
    },
  };
}

function build({ device } = {}) {
  const whisperServer = Object.assign(nativeServer(), { modelPath: "/models/ggml-base.bin" });
  const parakeetServer = Object.assign(nativeServer(), { modelName: "parakeet-tdt-0.6b-v3" });
  const llamaServer = Object.assign(nativeServer(), { modelPath: null });
  const database = {
    activeAccountId: null,
    setActiveAccountId(accountId) {
      this.activeAccountId = accountId;
    },
  };
  const stoppedMeetings = [];
  const target = {
    sessionId: "test-session",
    databaseManager: new Proxy(database, {
      get: (value, property) => (property in value ? value[property] : anything()),
    }),
    whisperManager: {
      serverManager: whisperServer,
      getModelPath: (id) => `/models/ggml-${id}.bin`,
    },
    parakeetManager: {
      serverManager: { wsServer: parakeetServer },
      getModelPath: (id) => `/models/${id}`,
    },
    _meetingMicStreaming: null,
    _meetingSystemStreaming: null,
    _activeEnterpriseAudioMeeting: false,
    _activeLocalMeetingLease: null,
  };
  const fakeThis = new Proxy(target, {
    get: (value, property) => (property in value ? value[property] : anything()),
  });
  const llmManager = { serverManager: llamaServer, getModelsDir: () => "/llm" };

  const IPCHandlers = require(handlersModulePath);
  const Ctor = IPCHandlers.default || IPCHandlers;
  Ctor.prototype._initLocalModelPolicy.call(fakeThis, llmManager);
  withDevicePolicy(fakeThis);
  if (device) target.managedDevicePolicy = { getSnapshot: () => device, subscribe: () => () => {} };
  Ctor.prototype.setupHandlers.call(fakeThis);
  target._stopMeetingForPolicy = (reason) => stoppedMeetings.push(reason);
  clearInterval(target._localModelPolicyRefreshTimer);

  const servers = [whisperServer, parakeetServer];
  return {
    target,
    gate: target._localModelPolicy,
    whisperServer,
    parakeetServer,
    llamaServer,
    database,
    stoppedMeetings,
    stops: () => servers.reduce((sum, server) => sum + server.stops, 0),
    tokenChanged: (state) => {
      tokenState = state;
      Ctor.prototype._handleAuthTokenChange.call(fakeThis, state);
    },
    setScope: (accountId) =>
      handlers.get("set-active-account-scope")({}, accountId, tokenState.generation),
    teardown() {
      target.metaActivation?.dispose?.();
    },
  };
}

// Signed in as one account with its verdict held, the way a running app is.
async function signedIn(t, { token = "token-a", generation = 1, account = "account-a", policy }) {
  tokenState = { token: null, generation: generation - 1 };
  fetchedHeaders.length = 0;
  fs.rmSync(path.join(userDataDirectory, "workspace-policy.json"), { force: true });
  const app = build();
  t.after(() => app.teardown());
  policyFetch = async () => policy();
  tokenState = { token, generation };
  assert.deepEqual(await app.setScope(account), { success: true });
  await settle();
  await app.gate.resolve();
  await settle();
  app.stoppedMeetings.length = 0;
  return app;
}

test.after(() => {
  Date.now = realNow;
  Module._load = originalLoad;
  fs.rmSync(userDataDirectory, { recursive: true, force: true });
});

test("a device policy's local model allow-list applies to a guest", async (t) => {
  const { normalizeDeviceValues } = require("../../src/helpers/managedDevicePolicy");
  tokenState = { token: null, generation: 50 };
  const policy = managedPolicy({
    transcription: { allowedModes: ["local"], allowedLocalModels: ["small"] },
    llm: { allowedModes: ["local"] },
  });
  const app = build({
    device: normalizeDeviceValues({ Policy: JSON.stringify(policy), RequireSignIn: false }),
  });
  t.after(() => app.teardown());

  await assert.rejects(app.gate.authorize("transcription", "base"), {
    code: "POLICY_MODEL_BLOCKED",
  });
  app.gate.release(await app.gate.authorize("transcription", "small"));
});

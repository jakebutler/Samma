const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { managedPolicy } = require("./harness/policyFixtures");
const { deferred } = require("./harness/deferred");
const { withDevicePolicy } = require("./harness/devicePolicy");
const { productOperationAllowed } = require("../../src/helpers/productPolicy");

const handlersModulePath = require.resolve("../../src/helpers/ipcHandlers");
const originalLoad = Module._load;
const userDataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "local-model-wiring-"));
process.env.OPENWHISPR_API_URL = "https://api.openwhispr.test";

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

for (const [label, policy] of [
  ["an unmanaged user", unmanaged],
  ["a managed user whose model is approved", () => managed(["base", "parakeet-tdt-0.6b-v3"])],
]) {
  test(`token rotation stops and aborts nothing for ${label}`, async (t) => {
    const app = await signedIn(t, { policy });
    const job = await app.gate.authorize("transcription", "base");
    app.target._activeLocalMeetingLease = await app.gate.authorize("transcription", "base");
    const answer = deferred();
    policyFetch = () => answer.promise;

    app.tokenChanged({ token: "token-rotated", generation: 2 });
    await app.setScope("account-a");
    await settle();

    assert.equal(job.signal.aborted, false);
    assert.doesNotThrow(() => app.gate.assertCurrent(job));
    assert.equal(app.stops(), 0);
    assert.deepEqual(app.stoppedMeetings, []);
    // The account's held verdict answers new work while the rotated credential's loads.
    assert.equal(app.gate.failure("transcription", "base"), null);

    answer.resolve(policy());
    await settle();
    assert.equal(app.gate.failure("transcription", "base"), null);
    assert.equal(job.signal.aborted, false);
    assert.equal(app.stops(), 0);
    assert.deepEqual(app.stoppedMeetings, []);
  });
}

test("a failed lookup with nothing held leaves an unmanaged user every local feature", async (t) => {
  tokenState = { token: "token-never-held", generation: 1 };
  const app = build();
  t.after(() => app.teardown());
  policyFetch = async () => {
    throw new Error("offline");
  };
  app.target.windowManager = { controlPanelWindow: null };
  app.target.textEditMonitor = null;
  const screen = { data: "image", mediaType: "image/jpeg" };
  t.mock.method(require("../../src/helpers/screenContextCapture"), "captureActiveDisplay", () =>
    Promise.resolve(screen)
  );

  app.gate.release(await app.gate.authorize("transcription", "base"));
  assert.equal(await app.target._audioFeaturePolicy.resolve("meeting"), null);
  assert.equal(await app.target._audioFeaturePolicy.resolve("upload"), null);
  assert.equal(await handlers.get("capture-screen-context")({ sender: {} }), screen);
});

test("clearing a session that never existed leaves a guest's running work alone", async (t) => {
  tokenState = { token: null, generation: 40 };
  const app = build();
  t.after(() => app.teardown());
  await settle();
  const job = await app.gate.authorize("transcription", "base");

  app.tokenChanged({ token: null, generation: 41 });

  assert.equal(job.signal.aborted, false);
  assert.equal(app.gate.failure("transcription", "base"), null);
  assert.deepEqual(app.stoppedMeetings, [], "a guest's meeting keeps recording");
  app.gate.release(job);
});

test("signing out cancels running work; the guest it leaves can start new work", async (t) => {
  const app = await signedIn(t, {
    policy: () => managed(["base", "parakeet-tdt-0.6b-v3"]),
  });
  const job = await app.gate.authorize("transcription", "base");
  app.target._activeLocalMeetingLease = await app.gate.authorize("transcription", "base");
  policyFetch = async () => {
    throw new Error("a guest makes no policy request");
  };
  await settle();
  fetchedHeaders.length = 0;

  app.tokenChanged({ token: null, generation: 2 });

  assert.equal(job.signal.reason?.code, "POLICY_UNRESOLVABLE");
  assert.deepEqual(app.stoppedMeetings, ["accountChanged"]);
  assert.equal(app.stops(), 0);
  assert.equal(app.gate.failure("transcription", "small"), null);
  await settle();
  assert.equal(fetchedHeaders.length, 0);
});

test("no first policy answer is taken while registering handlers", async (t) => {
  tokenState = { token: null, generation: 20 };
  const app = build();
  t.after(() => app.teardown());
  await settle();
  assert.equal(
    app.gate.failure("transcription", "base").code,
    "POLICY_UNRESOLVABLE",
    "a session waiting for its bearer migration isn't a proven guest yet"
  );
});

test("cookies with no session in them prove a guest, without asking the API", async (t) => {
  electronStub.session.defaultSession = {
    cookies: { get: async () => [{ name: "stray", value: "x" }] },
  };
  t.after(() => {
    delete electronStub.session.defaultSession;
  });
  tokenState = { token: null, generation: 31 };
  const app = build();
  t.after(() => app.teardown());
  policyFetch = async () => {
    throw new Error("offline");
  };
  fetchedHeaders.length = 0;

  const IPCHandlers = require(handlersModulePath);
  (IPCHandlers.default || IPCHandlers).prototype.loadLocalModelPolicy.call(app.target);
  await settle();

  assert.equal(app.gate.failure("transcription", "base"), null);
  assert.equal(fetchedHeaders.length, 0);
});

test("a session cookie the API rejects is over, so that guest keeps local models", async (t) => {
  electronStub.session.defaultSession = {
    cookies: { get: async () => [{ name: "openwhispr.session_token", value: "expired" }] },
  };
  t.after(() => {
    delete electronStub.session.defaultSession;
  });
  tokenState = { token: null, generation: 33 };
  const app = build();
  t.after(() => app.teardown());
  policyFetch = async () => json({ error: "No session" }, 401);

  const IPCHandlers = require(handlersModulePath);
  (IPCHandlers.default || IPCHandlers).prototype.loadLocalModelPolicy.call(app.target);
  await settle();

  assert.equal(app.gate.failure("transcription", "base"), null);
});

test("other lookup failures don't prove a session cookie holder is a guest", async (t) => {
  electronStub.session.defaultSession = {
    cookies: { get: async () => [{ name: "openwhispr.session_token", value: "unreachable" }] },
  };
  t.after(() => {
    delete electronStub.session.defaultSession;
  });
  tokenState = { token: null, generation: 32 };
  const app = build();
  t.after(() => app.teardown());
  policyFetch = async () => json({}, 503);

  const IPCHandlers = require(handlersModulePath);
  (IPCHandlers.default || IPCHandlers).prototype.loadLocalModelPolicy.call(app.target);
  await settle();

  assert.equal(app.target.effectivePolicyManager.getCurrent().workspaceRequired, true);
});

test("a credential read that fails isn't the server's verdict, so it locks no one out", async (t) => {
  // Only the unscoped fallback read, which nothing catches, fails, and once.
  let fallbackReads = 0;
  electronStub.session.defaultSession = {
    cookies: {
      get: async ({ url }) => {
        if (url) return [];
        if (++fallbackReads === 1) throw new Error("cookie store locked");
        return [{ name: "openwhispr.session_token", value: "unmanaged" }];
      },
    },
  };
  t.after(() => {
    delete electronStub.session.defaultSession;
  });
  tokenState = { token: null, generation: 34 };
  const app = build();
  t.after(() => app.teardown());
  policyFetch = async () => {
    throw new Error("offline");
  };

  // The read fails, then the lookup finds the network down, with nothing held.
  await app.target.refreshEffectivePolicy();
  await app.target.refreshEffectivePolicy();
  await settle();

  assert.equal(app.target.effectivePolicyManager.getCurrent().managed, false);
  assert.equal(app.gate.failure("transcription", "base"), null);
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

test("startup loads the policy after the bearer migration", () => {
  const main = fs.readFileSync(path.join(__dirname, "../../main.js"), "utf8");
  const migration = main.indexOf("await migrateCookieToBearerToken();");
  const load = main.indexOf("ipcHandlers.loadLocalModelPolicy();");
  assert.ok(migration >= 0 && load > migration);
  assert.ok(load < main.indexOf("whisperManager.initializeAtStartup"));
});

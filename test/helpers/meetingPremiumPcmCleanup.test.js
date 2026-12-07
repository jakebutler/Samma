const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

// Review finding (art_gQcNJmpS, first 🟡 Medium): the premium batch's PCM
// copy leaked in /tmp on the job's early-return paths (no note id, missing
// key) — captureMeetingDiarizationState made the copy but only the async
// IIFE's finally unlinked it. These tests drive the real method under a
// stubbed electron and assert the file is gone on both paths.
//
// Same harness shape as apiKeyUpdatesIpc.test.js: stub electron, run
// setupHandlers on a proxy target, call the registered handlers/methods
// directly. better-sqlite3 is CI-only, so nothing here touches the DB paths.

const modulePath = require.resolve("../../src/helpers/ipcHandlers");
const handlers = new Map();
const eventHandlers = new Map();
const electron = {
  app: {
    getPath: () => os.tmpdir(),
    getName: () => "test",
    getVersion: () => "0.0.0",
    on() {},
    isPackaged: false,
  },
  ipcMain: {
    handle: (name, fn) => handlers.set(name, fn),
    on: (name, fn) => eventHandlers.set(name, fn),
    removeHandler() {},
  },
  BrowserWindow: { getAllWindows: () => [] },
  net: { fetch: async () => ({ ok: true, json: async () => ({}) }) },
  shell: {},
  dialog: {},
  screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 0, height: 0 } }) },
  systemPreferences: { getMediaAccessStatus: () => "granted" },
  session: { fromPartition: () => ({}), defaultSession: { webRequest: { onBeforeRequest() {} } } },
};
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "electron") return electron;
  if (request === "./debugLogger") return new Proxy({}, { get: () => () => {} });
  if (request === "./tokenStore")
    return {
      get: () => "account",
      getState: () => ({ token: "account", generation: 1 }),
      subscribe: () => () => {},
    };
  if (request === "./accountScopeBinding")
    return {
      ...originalLoad.call(this, request, parent, isMain),
      read: () => null,
      resolveActiveAccountScope: ({ generation }) => ({
        accountId: "personal-account",
        authGeneration: generation,
      }),
    };
  return originalLoad.call(this, request, parent, isMain);
};
test.after(() => {
  Module._load = originalLoad;
});

function anything() {
  return new Proxy(function () {}, {
    get: (_target, property) => {
      if (property === Symbol.toPrimitive || property === "toString") return () => "";
      if (property === "then") return undefined;
      return anything();
    },
    apply: () => anything(),
  });
}
const keys = new Map();
const environmentManager = {
  getAssemblyAIKey: () => keys.get("assemblyai") || "",
  saveAssemblyAIKey: (key) => (keys.set("assemblyai", key), { success: true }),
  getElevenlabsKey: () => keys.get("elevenlabs") || "",
  saveElevenlabsKey: (key) => (keys.set("elevenlabs", key), { success: true }),
};
const target = { environmentManager };
const handlersThis = new Proxy(target, {
  get: (value, property) => (property in value ? value[property] : anything()),
});

test.before(async () => {
  const IPCHandlers = require(modulePath);
  IPCHandlers.prototype.setupHandlers.call(handlersThis);
});

function makePcmCopy() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ow-premium-test-"));
  const pcmPath = path.join(dir, "ow-premium-1234.pcm");
  fs.writeFileSync(pcmPath, Buffer.alloc(1024, 7));
  return pcmPath;
}

async function assertEventuallyUnlinked(pcmPath) {
  const deadline = Date.now() + 2000;
  while (fs.existsSync(pcmPath)) {
    if (Date.now() > deadline) {
      assert.fail(`the PCM copy was never unlinked: ${pcmPath}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function fakeWin() {
  const sent = [];
  return {
    sent,
    isDestroyed: () => false,
    webContents: { send: (channel, payload) => sent.push([channel, payload]) },
  };
}

test("a premium plan with no note id unlinks its PCM copy and reports nothing", async () => {
  const IPCHandlers = require(modulePath);
  const pcmPath = makePcmCopy();
  const win = fakeWin();

  IPCHandlers.prototype._runPremiumBatchTranscription.call(handlersThis, {
    plan: { provider: "assemblyai", pcmPath },
    sessionId: "session-1",
    noteId: null,
    win,
    diarizationSessionId: "diar-1",
  });

  await assertEventuallyUnlinked(pcmPath);
  assert.deepEqual(win.sent, [], "nothing is reported for a session with no note");
});

test("a premium plan with no key saved unlinks its PCM copy and reports API_KEY_MISSING", async () => {
  const IPCHandlers = require(modulePath);
  const pcmPath = makePcmCopy();
  const win = fakeWin();
  keys.delete("assemblyai");

  IPCHandlers.prototype._runPremiumBatchTranscription.call(handlersThis, {
    plan: { provider: "assemblyai", pcmPath },
    sessionId: "session-1",
    noteId: 42,
    win,
    diarizationSessionId: "diar-1",
  });

  await assertEventuallyUnlinked(pcmPath);
  assert.deepEqual(
    win.sent,
    [
      [
        "meeting-premium-transcription-complete",
        {
          sessionId: "session-1",
          diarizationSessionId: "diar-1",
          noteId: 42,
          provider: "assemblyai",
          ok: false,
          code: "API_KEY_MISSING",
          message: "No API key saved for this provider",
        },
      ],
    ],
    "the renderer still hears why the premium batch did not run"
  );
});

test("a premium plan without preserved audio still reports, and unlinks nothing", () => {
  const IPCHandlers = require(modulePath);
  const win = fakeWin();

  IPCHandlers.prototype._runPremiumBatchTranscription.call(handlersThis, {
    plan: { provider: "elevenlabs", pcmPath: null },
    sessionId: "session-1",
    noteId: 42,
    win,
    diarizationSessionId: "diar-1",
  });

  assert.equal(win.sent.length, 1);
  assert.equal(win.sent[0][1].ok, false);
  assert.equal(win.sent[0][1].code, "error");
});

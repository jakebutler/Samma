const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

// Review finding (art_gQcNJmpS, second 🟡 Medium): the meeting notification's
// key-presence probe pulled the full key string across IPC and discarded it,
// while its comment claimed booleans-only. The has-*-key handlers answer
// "is a key saved?" with a boolean; these tests pin that contract.
//
// Same harness shape as apiKeyUpdatesIpc.test.js: stub electron, run
// setupHandlers on a proxy target, invoke the registered handlers directly.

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

const invoke = (channel, ...args) => handlers.get(channel)({ sender: { id: 1 } }, ...args);

test("has-assemblyai-key answers presence as a boolean, never the value", () => {
  keys.set("assemblyai", "sk-secret-assemblyai-value");
  const present = invoke("has-assemblyai-key");
  assert.equal(present, true);
  assert.notEqual(present, "sk-secret-assemblyai-value");
  assert.equal(typeof present, "boolean", "a boolean crosses IPC, not a string");

  keys.set("assemblyai", "");
  assert.equal(invoke("has-assemblyai-key"), false, "an empty/cleared key is absent");
});

test("has-elevenlabs-key answers presence as a boolean, never the value", () => {
  keys.set("elevenlabs", "sk-secret-elevenlabs-value");
  const present = invoke("has-elevenlabs-key");
  assert.equal(present, true);
  assert.notEqual(present, "sk-secret-elevenlabs-value");
  assert.equal(typeof present, "boolean", "a boolean crosses IPC, not a string");

  keys.delete("elevenlabs");
  assert.equal(invoke("has-elevenlabs-key"), false, "no key is absent");
});

// The overlay's presence probe must use the boolean handlers — the raw
// getters would pull the full key string into the notification renderer.
test("the notification overlay probes presence, not key values", () => {
  const overlaySrc = fs.readFileSync(
    path.join(__dirname, "../../src/components/MeetingNotificationOverlay.tsx"),
    "utf8"
  );
  assert.match(overlaySrc, /hasAssemblyAIKey\?\.\(\)/, "the probe uses the boolean handler");
  assert.match(overlaySrc, /hasElevenlabsKey\?\.\(\)/, "the probe uses the boolean handler");
  assert.doesNotMatch(
    overlaySrc,
    /getAssemblyAIKey|getElevenlabsKey/,
    "the overlay never pulls the raw getters"
  );
});

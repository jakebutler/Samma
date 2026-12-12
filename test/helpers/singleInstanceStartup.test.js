const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const mainPath = path.resolve(__dirname, "../../main.js");
const mainSource = fs.readFileSync(mainPath, "utf8");

function runStartup({ lockAvailable, hidden }) {
  const events = [];
  const exited = Symbol("app.exit");
  const continued = Symbol("post-lock startup");
  const app = {
    commandLine: { appendSwitch() {} },
    getPath: () => "/fixture/user-data",
    setPath() {},
    setDesktopName() {},
    isDefaultProtocolClient: () => false,
    setAsDefaultProtocolClient: () => {
      events.push(["protocol"]);
      return true;
    },
    getName: () => "Samma",
    requestSingleInstanceLock: () => {
      events.push(["lock"]);
      return lockAvailable;
    },
    exit: (code) => {
      events.push(["exit", code]);
      // Model app.exit's immediate termination rather than continuing a mock process.
      throw exited;
    },
  };
  const mocks = {
    electron: { app },
    path,
    http: {},
    tls: { getCACertificates: () => [] },
    dotenv: { config: () => ({}) },
    "./src/helpers/hotkeyRepeatGate": { createHotkeyRepeatGate() {} },
    "./src/helpers/userDataMigration": { migrateLegacyUserData: () => undefined },
  };
  const context = {
    require: (name) => {
      if (name === "./src/helpers/environment") {
        events.push(["continue"]);
        throw continued;
      }
      assert.ok(Object.hasOwn(mocks, name), `Unexpected startup dependency: ${name}`);
      return mocks[name];
    },
    __dirname: path.dirname(mainPath),
    __filename: mainPath,
    process: {
      platform: "darwin",
      execPath: "/fixture/samma",
      argv: ["/fixture/samma", ...(hidden ? ["--hidden"] : []), "fixture-private-arg"],
      env: { SAMMA_CHANNEL: "production" },
      on() {},
    },
    console: {
      warn: (...args) => events.push(["warn", ...args]),
      error: (...args) => events.push(["error", ...args]),
    },
  };
  assert.throws(
    () => vm.runInNewContext(mainSource, context, { filename: mainPath }),
    (error) => error === (lockAvailable ? continued : exited)
  );
  return events;
}

for (const hidden of [false, true]) {
  test(`failed single-instance lock logs before exiting (hidden=${hidden})`, () => {
    const events = runStartup({ lockAvailable: false, hidden });
    assert.deepEqual(
      events.map(([event]) => event),
      ["protocol", "lock", "warn", "exit"]
    );
    assert.match(events[2][1], /single-instance lock/i);
    assert.match(events[2][1], /another.*instance.*may/i);
    assert.equal(events[3][1], 0);
    assert.ok(!JSON.stringify(events).includes("fixture-private-arg"));
    assert.ok(!JSON.stringify(events).includes("/fixture/user-data"));
  });
}

test("successful single-instance lock continues startup without failure logging", () => {
  assert.deepEqual(runStartup({ lockAvailable: true, hidden: true }), [
    ["protocol"],
    ["lock"],
    ["continue"],
  ]);
});

test("cold startup with a legacy session cookie opens the window without an account request", async () => {
  const requests = [];
  const fetch = (...args) => { requests.push(args[0]); throw Error("Unexpected network request"); };
  const reachedWindow = Symbol("first window");
  const quietManager = new Proxy({}, { get: () => () => undefined });
  const electronSession = { defaultSession: { cookies: { get: async () => [{ value: "fixture" }] } } };
  // Execute the startup orchestrator up to its first window. Managers that normally
  // start native processes or connect to update services are isolated here.
  const context = {
    require: (name) => {
      if (name.endsWith("tokenStore")) return { get: () => null, set() {} };
      if (name.endsWith("registryMetadata.json")) return {};
      if (name.endsWith("debugLogger")) return quietManager;
      throw Error("Unexpected dependency " + name);
    },
    reapStaleSidecars: async () => {}, configureInstalledModels() {}, path, __dirname,
    app: { getPath: () => "/fixture", getVersion: () => "1" }, session: electronSession,
    fetch, net: { fetch }, process: { env: {}, platform: "darwin" },
    bundledRegistryData: {}, registryTrustedKeys: {}, createRegistryLoader: () => quietManager,
    registerRegistryIpc() {}, ipcMain: quietManager, initializeCoreManagers() {},
    installManagedNetworkGuard() {}, managedDevicePolicy: { start() {}, getSnapshot: () => ({}) },
    environmentManager: quietManager, ipcHandlers: quietManager, updateManager: quietManager,
    resetWhisperGpuFailureOnUpgrade() {}, registerSidecars() {}, dockManager: quietManager,
    CliBridge: class { async start() {} }, wasLaunchedAtLoginHidden: () => false,
    windowManager: new Proxy({}, { get: (_, key) => key === "createMainWindow"
      ? () => { throw reachedWindow; } : () => undefined }),
  };
  const ts = require("typescript");
  const source = ts.createSourceFile(mainPath, mainSource, ts.ScriptTarget.Latest, true);
  const functions = source.statements.filter(ts.isFunctionDeclaration).map((fn) => fn.getText(source));
  // Keep startup's dependencies isolated but execute any cookie exchange helper
  // defined by main itself, so a restored legacy boot call is detectable.
  const helpers = functions.filter((fn) => /function (?:startApp|migrateCookieToBearerToken|exchangeSignedTokenForRawBearer|getOauthCookieName|resolveAuthUrl)\(/.test(fn));
  await assert.rejects(vm.runInNewContext(helpers.join("\n") + "\nstartApp()", context),
    (error) => error === reachedWindow);
  assert.deepEqual(requests, []);
});

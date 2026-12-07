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

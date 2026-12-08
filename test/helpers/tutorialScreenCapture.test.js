const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const {
  startTutorialSession,
  captureSessionScreenshot,
  finishSession,
} = require("../../src/helpers/tutorialSession");

function loadCapture(t, getSources) {
  const electron = {
    desktopCapturer: { getSources },
    screen: {
      getCursorScreenPoint: () => ({ x: 0, y: 0 }),
      getDisplayNearestPoint: () => ({ id: 1, size: { width: 2, height: 2 } }),
    },
  };
  const load = Module._load;
  t.mock.method(Module, "_load", function (name, ...args) {
    if (name === "electron") return electron;
    if (name === "./screenContextCapture") return { getAccessStatus: () => "granted" };
    if (name === "./debugLogger") return { warn() {} };
    return load.call(this, name, ...args);
  });
  const modulePath = require.resolve("../../src/helpers/tutorialScreenCapture");
  delete require.cache[modulePath];
  return require(modulePath).captureTutorialScreenshot;
}

test("a pre-start native epoch is recorded at admission even if the system clock moves backward", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tutorial-clock-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const session = startTutorialSession({ audioPath: path.join(dir, "narration.wav") });
  t.mock.method(Date, "now", () => session.startedAt - 1000);
  const shot = await captureSessionScreenshot(
    session,
    { source: "click", at: session.startedAt - 60000 },
    async () => ({})
  );
  const record = await finishSession(session);
  assert.equal(shot.t, 0);
  assert.equal(record.events[0].t, 0);
  assert.equal(record.endedAt, record.startedAt);
});

test("only a near-uniform Electron bitmap flags the captured screenshot as potentially blank", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tutorial-bitmap-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const data = Buffer.alloc(16);
  const thumbnail = {
    getSize: () => ({ width: 2, height: 2 }),
    toBitmap: () => data,
    toPNG: () => Buffer.from("sample PNG"),
    isEmpty: () => false,
  };
  const capture = loadCapture(t, async () => [{ display_id: "1", thumbnail }]);
  assert.equal((await capture({ filePath: path.join(dir, "blank.png") })).nearUniform, true);
  data.fill(255, 0, 4);
  assert.equal((await capture({ filePath: path.join(dir, "content.png") })).nearUniform, false);
});

test("a stalled screen read releases Stop and its late reply cannot write a PNG", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tutorial-stalled-shot-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const read = Promise.withResolvers();
  const captureTutorialScreenshot = loadCapture(t, () => read.promise);
  const session = startTutorialSession({ audioPath: path.join(dir, "narration.wav") });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const shot = captureSessionScreenshot(session, { source: "manual" }, captureTutorialScreenshot);
  await Promise.resolve();
  const stopped = finishSession(session);
  t.mock.timers.runAll();
  assert.equal((await shot).success, false);
  const record = await stopped;
  assert.equal(record.events.length, 0);
  assert.equal(record.captureFailures.length, 1);
  let readThumbnail = false;
  read.resolve([
    {
      display_id: "1",
      get thumbnail() {
        readThumbnail = true;
        throw Error("late screen read");
      },
    },
  ]);
  await new Promise(setImmediate);
  assert.equal(readThumbnail, false);
  assert.deepEqual(fs.readdirSync(dir), ["narration.wav"]);
});

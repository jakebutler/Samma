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

test("a stalled screen read releases Stop and its late reply cannot write a PNG", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tutorial-stalled-shot-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const read = Promise.withResolvers();
  const electron = {
    desktopCapturer: { getSources: () => read.promise },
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
  const { captureTutorialScreenshot } = require("../../src/helpers/tutorialScreenCapture");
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
      },
    },
  ]);
  await new Promise(setImmediate);
  assert.equal(readThumbnail, false);
  assert.deepEqual(fs.readdirSync(dir), ["narration.wav"]);
});

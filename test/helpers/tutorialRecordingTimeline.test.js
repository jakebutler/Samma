const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const {
  startTutorialSession,
  appendSessionAudio,
  captureSessionScreenshot,
  collapsedEvents,
  finishSession,
} = require("../../src/helpers/tutorialSession");
const { tutorialPcmWorkletSource } = require("../../src/utils/tutorialPcmWorklet.ts");
const { alignScreenshotsToSegments } = require("../../src/helpers/tutorialAlignment");

test("delayed clicks and in-flight manual shots follow recorded PCM across two suspends", async (t) => {
  let now = Date.UTC(2026, 11, 8);
  t.mock.method(Date, "now", () => now);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tutorial-timeline-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = startTutorialSession({ audioPath: path.join(root, "narration.wav") });
  const start = now;
  const pendingAudio = [];
  let Processor;
  vm.runInNewContext(tutorialPcmWorkletSource, {
    Date,
    Int16Array,
    AudioWorkletProcessor: class {
      constructor() {
        this.port = { postMessage: (data) => pendingAudio.push(data) };
      }
    },
    registerProcessor: (_, implementation) => (Processor = implementation),
  });
  const worklet = new Processor();
  const quantum = new Float32Array(128);
  function record(ms) {
    for (let elapsed = 0; elapsed < ms; elapsed += 8) {
      worklet.process([[quantum]]);
      now += 8;
    }
  }
  function drain() {
    for (const block of pendingAudio.splice(0)) appendSessionAudio(session, block);
  }
  function shot(source, at, gate) {
    return captureSessionScreenshot(session, { source, at }, async ({ filePath }) => {
      await gate;
      fs.writeFileSync(filePath, "fixture");
      return {};
    });
  }
  record(800);
  await shot("manual"); // ordinary timing, mid-block
  record(2200);
  const preSleepClick = now - 56;
  now += 3_600_000;
  record(168);
  await shot("click", now - 8);
  await shot("click", preSleepClick); // native delivery after a later click
  const pending = Promise.withResolvers();
  const manual = shot("manual", undefined, pending.promise);
  drain(); // all pre-sleep IPC was queued until now
  record(1232);
  now += 60_000; // 200 ms still in the worklet's partial batch
  record(400);
  await shot("manual");
  record(1200);
  const stop = now;
  now += 1000; // final partial flush has its own original capture epoch
  worklet.port.onmessage({ data: { type: "stop" } });
  assert.equal(pendingAudio.pop().type, "flushed");
  drain();
  const stopping = finishSession(session, stop);
  pending.resolve();
  await manual;
  const result = await stopping;
  assert.equal(result.startedAt, start);
  assert.equal(result.endedAt, start + 3_666_000);
  assert.equal(fs.readFileSync(session.audioPath).readUInt32LE(40) / 32, 6000);
  assert.deepEqual(
    result.events.map(({ seq, t, source }) => [seq, t, source]),
    [
      [1, 800, "manual"],
      [3, 2944, "click"],
      [2, 3160, "click"],
      [4, 3168, "manual"],
      [5, 4800, "manual"],
    ]
  );
  const { steps, unattached } = alignScreenshotsToSegments(
    [
      { start: 0, end: 3000, text: "Before sleep." },
      { start: 3000, end: 4000, text: "After wake." },
      { start: 4000, end: 6000, text: "Finish." },
    ],
    collapsedEvents(result.events)
  );
  assert.deepEqual(
    steps.map((s) => s.screenshots.map((e) => e.seq)),
    [[1, 3], [2, 4], [5]]
  );
  assert.deepEqual(unattached, []);
});

test("timestamp-free PCM uses block receipt, preserving capture order at a shared WAV offset", async (t) => {
  let now = 100_000;
  t.mock.method(Date, "now", () => now);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tutorial-raw-pcm-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = startTutorialSession({ audioPath: path.join(root, "narration.wav") });
  now += 3000;
  appendSessionAudio(session, Buffer.alloc(3 * 32_000));
  now += 3_600_000;
  const wake = now;
  const capture = async () => ({});
  now += 25;
  await captureSessionScreenshot(session, { source: "manual" }, capture);
  await captureSessionScreenshot(session, { source: "click", at: wake }, capture);
  now += 1000;
  await captureSessionScreenshot(session, { source: "manual" }, capture);
  // Mic resumes 100 ms after wake. The first two shots share the same WAV
  // boundary, and the later native delivery belongs first.
  now = wake + 3100;
  appendSessionAudio(session, Buffer.alloc(3 * 32_000));
  const { events } = await finishSession(session);
  assert.deepEqual(
    events.map((e) => [e.seq, e.t]),
    [
      [2, 3000],
      [1, 3000],
      [3, 3925],
    ]
  );
  const segment = { start: 3000, end: 6000, text: "After." };
  assert.deepEqual(alignScreenshotsToSegments([segment], events).steps[0].screenshots, events);
});

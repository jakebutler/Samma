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
const {
  createTutorialPcmClock,
  tutorialPcmWorkletSource,
} = require("../../src/utils/tutorialPcmWorklet.ts");
const { alignScreenshotsToSegments } = require("../../src/helpers/tutorialAlignment");

function queuedWorklet(frameTime) {
  const blocks = [];
  let Processor;
  vm.runInNewContext(tutorialPcmWorkletSource, {
    Date,
    Int16Array,
    get currentTime() {
      return frameTime() / 1000;
    },
    AudioWorkletProcessor: class {
      constructor() {
        this.port = { postMessage: (block) => blocks.push(block) };
      }
    },
    registerProcessor: (_, processor) => (Processor = processor),
  });
  return { worklet: new Processor(), blocks };
}

test("delayed clicks and in-flight manual shots follow recorded PCM across two suspends", async (t) => {
  let now = Date.UTC(2026, 11, 8);
  t.mock.method(Date, "now", () => now);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tutorial-timeline-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = startTutorialSession({ audioPath: path.join(root, "narration.wav") });
  const start = now;
  const clock = () => now - start + 50_000;
  t.mock.method(process.hrtime, "bigint", () => BigInt(clock()) * 1000000n);
  let frameMs = 0;
  const stamp = createTutorialPcmClock(
    {
      get currentTime() {
        return frameMs / 1000;
      },
    },
    clock
  );
  const { worklet, blocks: pendingAudio } = queuedWorklet(() => frameMs);
  const quantum = new Float32Array(128);
  function record(ms) {
    for (let elapsed = 0; elapsed < ms; elapsed += 8) {
      worklet.process([[quantum]]);
      frameMs += 8;
      now += 8;
    }
  }
  function drain() {
    for (const block of pendingAudio.splice(0)) appendSessionAudio(session, stamp(block));
  }
  function shot(source, at, gate) {
    return captureSessionScreenshot(
      session,
      { source, at, clockMs: at === undefined ? undefined : at - start + 50_000 },
      async ({ filePath }) => {
        await gate;
        fs.writeFileSync(filePath, "fixture");
        return {};
      }
    );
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

for (const source of ["manual", "click"]) {
  test(`${source} shots at repeated wall epochs retain their own PCM positions`, async (t) => {
    let wall = 100_000;
    let clock = 50_000;
    t.mock.method(Date, "now", () => wall);
    t.mock.method(process.hrtime, "bigint", () => BigInt(clock) * 1000000n);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "tutorial-rollback-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const session = startTutorialSession({ audioPath: path.join(root, "narration.wav") });
    const { worklet, blocks } = queuedWorklet(() => clock - 50_000);
    const stamp = createTutorialPcmClock(
      {
        get currentTime() {
          return (clock - 50_000) / 1000;
        },
      },
      () => clock
    );
    function record(ms) {
      for (let i = 0; i < ms; i += 4) {
        worklet.process([[new Float32Array(64)]]);
        wall += 4;
        clock += 4;
      }
    }
    const shot = (at, clockMs) =>
      captureSessionScreenshot(session, { source, at, clockMs }, async () => ({}));
    record(1500);
    const before = [wall, clock];
    if (source === "manual") await shot();
    record(1500);
    wall -= 2000;
    record(500);
    await shot(...(source === "click" ? [wall, clock] : []));
    if (source === "click") await shot(...before); // queued before rollback, delivered after
    record(100);
    await shot(...(source === "click" ? [wall, clock] : []));
    record(2400);
    worklet.port.onmessage({ data: { type: "stop" } });
    assert.equal(blocks.pop().type, "flushed");
    for (const block of blocks) appendSessionAudio(session, stamp(block));
    const { events } = await finishSession(session);
    assert.equal(fs.readFileSync(session.audioPath).readUInt32LE(40), 6000 * 32);
    assert.deepEqual(
      events.map((e) => e.t),
      [1500, 3500, 3600]
    );
    assert.deepEqual(
      events.map((e) => e.capturedAtMs),
      [101500, 101500, 101600]
    );
    assert.deepEqual(
      collapsedEvents(events).map((e) => e.t),
      source === "click" ? [1500, 3600] : [1500, 3500, 3600]
    );
  });
}

test("a later clock edit restoring the initial epoch cannot move queued pre-sleep audio", (t) => {
  const context = { currentTime: 0 };
  let clock = 50000;
  let wall = 100000;
  t.mock.method(Date, "now", () => wall);
  const stamp = createTutorialPcmClock(context, () => clock);
  // No renderer delivery until after a sleep and a later, separate wall edit.
  context.currentTime = 6;
  clock += 3606000;
  wall += 6000;
  const starts = [
    [0, 100000],
    [1500, 101500],
    [3000, 3703000],
    [4500, 104500],
  ];
  assert.deepEqual(
    starts.map(
      ([frameMs, capturedAtMs]) => stamp({ frameMs, capturedAtMs, pcm: new ArrayBuffer(0) }).clockMs
    ),
    [50000, 51500, 3653000, 3654500]
  );
});

test("a rollback during sleep can hide the pause from the worklet wall and frame clocks", async (t) => {
  let wall = 100000;
  let clock = 50000;
  const context = { currentTime: 0 };
  t.mock.method(Date, "now", () => wall);
  t.mock.method(process.hrtime, "bigint", () => BigInt(clock) * 1000000n);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tutorial-hidden-suspend-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = startTutorialSession({ audioPath: path.join(root, "narration.wav") });
  const stamp = createTutorialPcmClock(context, () => clock);
  const shot = () => captureSessionScreenshot(session, { source: "manual" }, async () => ({}));
  wall += 1500;
  clock += 1500;
  await shot();
  // The wall is set back by exactly the time asleep, midway through queued PCM.
  clock += 3600000 + 2000;
  wall += 2000;
  await shot();
  clock += 2500;
  wall += 2500;
  context.currentTime = 6;
  for (let frameMs = 0; frameMs < 6000; frameMs += 300) {
    appendSessionAudio(
      session,
      stamp({ frameMs, capturedAtMs: 100000 + frameMs, pcm: Buffer.alloc(300 * 32) })
    );
  }
  const record = await finishSession(session);
  assert.deepEqual(
    record.events.map((e) => e.t),
    [1500, 3500]
  );
});

for (const editMs of [-2000, 2000, 6000]) {
  test(`queued PCM places shots on both wakes across a ${editMs} ms wall edit`, async (t) => {
    let frame = 0;
    let wall = 100_000;
    let clock = 50_000;
    t.mock.method(Date, "now", () => wall);
    t.mock.method(process.hrtime, "bigint", () => BigInt(clock) * 1000000n);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "tutorial-queued-wakes-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const session = startTutorialSession({ audioPath: path.join(root, "narration.wav") });
    const context = {
      get currentTime() {
        return frame / 1000;
      },
    };
    const stamp = createTutorialPcmClock(context, () => clock);
    const { worklet, blocks } = queuedWorklet(() => frame);
    const quantum = new Float32Array(64);
    function recordUntil(end) {
      while (frame < end) {
        worklet.process([[quantum]]);
        frame += 4;
        wall += 4;
        clock += 4;
      }
    }
    const shot = () => captureSessionScreenshot(session, { source: "manual" }, async () => ({}));
    recordUntil(1500);
    await shot();
    recordUntil(3000);
    clock += 60_000;
    wall += 60_000 + editMs;
    recordUntil(3500);
    await shot();
    recordUntil(4500);
    clock += 5000;
    wall += 5000;
    recordUntil(5000);
    await shot();
    recordUntil(6000);
    worklet.port.onmessage({ data: { type: "stop" } });
    assert.equal(blocks.pop().type, "flushed");
    for (const block of blocks) appendSessionAudio(session, stamp(block));
    const { events } = await finishSession(session);
    assert.equal(fs.readFileSync(session.audioPath).readUInt32LE(40), 6000 * 32);
    assert.deepEqual(
      events.map((e) => e.t),
      [1500, 3500, 5000]
    );
  });
}

for (const legacy of [true, false]) {
  test(`${legacy ? "legacy" : "native"} clicks at equal wall and WAV times keep the last burst frame`, async (t) => {
    let wall = 100_000;
    let clock = 50_000;
    t.mock.method(Date, "now", () => wall);
    t.mock.method(process.hrtime, "bigint", () => BigInt(clock) * 1000000n);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "tutorial-click-tie-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const session = startTutorialSession({ audioPath: path.join(root, "narration.wav") });
    appendSessionAudio(session, {
      pcm: Buffer.alloc(1000 * 32),
      capturedAtMs: wall,
      clockMs: clock,
    });
    // A previous wall-only click seeds the projection before the two tied shots.
    await captureSessionScreenshot(session, { source: "click", at: wall }, async () => ({}));
    wall += 1200;
    clock += 1199;
    const at = wall - 10;
    const shot = (nativeClock) =>
      captureSessionScreenshot(
        session,
        { source: "click", at, clockMs: legacy ? undefined : nativeClock },
        async () => ({})
      );
    await shot(clock - 10);
    wall += 1; // Wall ticked between callbacks within the same monotonic millisecond.
    await shot(clock - 11); // The native listener can identify an earlier event delivered later.
    const { events } = await finishSession(session);
    assert.deepEqual(
      events.map((e) => e.t),
      [0, 1000, 1000]
    );
    const order = legacy ? [1, 2, 3] : [1, 3, 2];
    assert.deepEqual(
      events.map((e) => e.seq),
      order
    );
    assert.deepEqual(
      collapsedEvents(events).map((e) => e.seq),
      [1, order[2]]
    );
  });
}

for (const delaySide of ["request", "reply"]) {
  test(`a slow initial clock ${delaySide} preserves offsets in an uninterrupted WAV`, async (t) => {
    const wallOrigin = 100_000;
    const clockOrigin = 50_000;
    let frameMs = 0;
    t.mock.method(Date, "now", () => wallOrigin + frameMs);
    t.mock.method(process.hrtime, "bigint", () => BigInt(clockOrigin + frameMs) * 1000000n);
    const context = {
      get currentTime() {
        return frameMs / 1000;
      },
    };
    let initial = true;
    const stamp = createTutorialPcmClock(context, () => {
      if (!initial) return clockOrigin + frameMs;
      initial = false;
      const before = clockOrigin + frameMs;
      frameMs += 300;
      return delaySide === "request" ? clockOrigin + frameMs : before;
    });
    const firstFrame = frameMs;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "tutorial-delayed-clock-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const session = startTutorialSession({ audioPath: path.join(root, "narration.wav") });
    const shots = [1200, 3200, 4700];
    for (let offset = 0; offset < 6000; offset += 100) {
      const blockFrame = frameMs;
      frameMs += 100;
      appendSessionAudio(
        session,
        stamp({
          frameMs: blockFrame,
          capturedAtMs: wallOrigin + blockFrame,
          pcm: Buffer.alloc(100 * 32),
        })
      );
      if (shots.includes(frameMs - firstFrame)) {
        await captureSessionScreenshot(session, { source: "manual" }, async () => ({}));
      }
    }
    assert.deepEqual(
      (await finishSession(session)).events.map((e) => e.t),
      shots
    );
  });
}

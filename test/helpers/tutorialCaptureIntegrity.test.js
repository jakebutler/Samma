const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const captureClock = require("../../src/helpers/tutorialCaptureClock");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");
const tutorialSession = require("../../src/helpers/tutorialSession");

function pngPixel(rgb) {
  const { deflateSync, crc32 } = require("node:zlib");
  const chunk = (type, data) => {
    const bytes = Buffer.concat([Buffer.from(type), data]);
    const size = Buffer.alloc(4);
    const checksum = Buffer.alloc(4);
    size.writeUInt32BE(data.length);
    checksum.writeUInt32BE(crc32(bytes));
    return Buffer.concat([size, bytes, checksum]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(Buffer.from([0, ...rgb]))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
const redPng = pngPixel([255, 0, 0]);
const bluePng = pngPixel([0, 0, 255]);

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "samma-t1-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => (resolve = done));
  return { promise, resolve };
}

function loadMain(root, captureTutorialScreenshot) {
  const { TutorialRecorder } = require("../../src/helpers/tutorialRecorder");
  const { TutorialDrafts } = require("../../src/helpers/tutorialDrafts");
  const notifications = [];
  const listeners = [];
  const sender = new EventEmitter();
  const settings = { whisperModel: "base", writerModel: null, language: null };
  const drafts = new TutorialDrafts({
    root: path.join(root, "tutorial-sessions"),
    getOwner: () => null,
  });
  const recorder = new TutorialRecorder({
    drafts,
    access: () => ({ granted: true }),
    listener: { start: (options) => listeners.push(options), stop() {} },
    capture: captureTutorialScreenshot,
    notify: (name, payload) => notifications.push({ name, payload }),
  });
  const main = {
    _startTutorialSession: () => recorder.start(settings, sender),
    _beginTutorialCapture: (id) => ({ id, ...recorder.begin(id, sender) }),
    _endTutorialCapture: (id) => recorder.end(id, sender),
    _appendTutorialAudio: (id, pcm) => recorder.audio(id, pcm, sender),
    _captureTutorialShot: (source, id, at) => recorder.shot(id, source, at),
    _stopTutorialSession: (id) => recorder.stop(id, settings, sender),
    _abortTutorialSessionStart: (id) => recorder.abortStart(id, sender),
    get _tutorialSession() {
      return recorder.live;
    },
    read: (id) => drafts.storage.manifest(id),
    audioPath: (id) => drafts.storage.input(id, "narration.wav"),
  };
  return { main, notifications, listeners };
}

test("real constructor stops a zero-shot recording with a valid 128-byte PCM WAV", async (t) => {
  const audioPath = path.join(tempRoot(t), "narration.wav");
  const session = tutorialSession.startTutorialSession({ audioPath });
  tutorialSession.appendSessionAudio(session, Buffer.alloc(128, 7));
  const first = tutorialSession.finishSession(session);
  const duplicate = tutorialSession.finishSession(session);
  assert.equal(first, duplicate);
  const record = await first;
  assert.equal(await duplicate, record);
  assert.deepEqual(record.events, []);
  const wav = fs.readFileSync(audioPath);
  assert.equal(wav.length, 172);
  assert.equal(wav.readUInt32LE(4), 164);
  assert.equal(wav.readUInt32LE(40), 128);
  assert.throws(
    () => tutorialSession.appendSessionAudio(session, Buffer.alloc(2)),
    /not recording/
  );
});

test("manual + native click share a UUID/sequence, drain at Stop and sort by admission time", async (t) => {
  const first = deferred();
  const second = deferred();
  const writes = [];
  const { main, listeners } = loadMain(tempRoot(t), async ({ filePath }) => {
    const index = writes.length;
    writes.push(filePath);
    await (index === 0 ? first : second).promise;
    fs.writeFileSync(filePath, index === 0 ? redPng : bluePng);
    return { filePath, nearUniform: index === 1 };
  });
  assert.equal((await main._stopTutorialSession()).success, false, "missing ID is refused");
  const start = main._beginTutorialCapture(main._startTutorialSession(null).id);
  const live = main._tutorialSession;
  assert.equal(main._appendTutorialAudio(undefined, Buffer.alloc(2)).success, false);
  assert.equal((await main._captureTutorialShot("manual")).success, false);
  assert.equal(path.basename(live.dir), start.id, "one UUID for directory and session");
  main._appendTutorialAudio(start.id, Buffer.alloc(3200));
  const manual = main._captureTutorialShot("manual", start.id, start.startedAt + 80);
  const click = listeners[0].capture(start.startedAt + 20);
  const stopping = main._stopTutorialSession(start.id);
  assert.equal(main._stopTutorialSession(start.id), stopping, "duplicate Stop joins");
  assert.equal((await main._captureTutorialShot("manual", start.id)).success, false);
  let stopped = false;
  void stopping.then(() => (stopped = true));
  await Promise.resolve();
  second.resolve();
  await click;
  assert.equal(stopped, false, "Stop waits for the earlier admitted manual shot");
  first.resolve();
  await manual;
  const result = await stopping;
  assert.equal(result.success, true);
  assert.deepEqual(await main._stopTutorialSession(start.id), result, "sealed Stop stays stable");
  assert.deepEqual(
    main.read(result.draftId).events.map((e) => [e.seq, e.tMs, e.source]),
    [
      [2, 20, "click"],
      [1, 80, "manual"],
    ]
  );
  assert.equal(main.read(result.draftId).events[0].nearUniform, true);
  assert.equal(new Set(writes).size, 2);
  assert.deepEqual(fs.readFileSync(writes[0]), redPng);
  assert.deepEqual(fs.readFileSync(writes[1]), bluePng);
  assert.notDeepEqual(fs.readFileSync(writes[0]), fs.readFileSync(writes[1]));
  assert.equal(fs.readFileSync(main.audioPath(result.draftId)).readUInt32LE(40), 3200);

  const next = main._startTutorialSession(null);
  assert.equal(main._appendTutorialAudio(start.id, Buffer.alloc(2)).success, false);
  assert.equal((await listeners[0].capture(Date.now())).success, false, "stale native callback");
  assert.equal((await main._captureTutorialShot("manual", start.id)).success, false);
  assert.equal((await main._abortTutorialSessionStart(start.id)).success, false);
  assert.equal(main._tutorialSession.session.id, next.id);
  await main._abortTutorialSessionStart(next.id);
});

test("timestamps tie by admission sequence; failed captures are surfaced without losing audio", async (t) => {
  const { main, notifications } = loadMain(tempRoot(t), async ({ filePath }) => {
    if (filePath.endsWith("0002.png")) return null;
    fs.writeFileSync(filePath, "png");
    return { filePath };
  });
  const { id, startedAt } = main._beginTutorialCapture(main._startTutorialSession(null).id);
  const captures = [1, 2, 3].map(() => main._captureTutorialShot("manual", id, startedAt + 10));
  main._appendTutorialAudio(id, Buffer.alloc(2));
  await Promise.all(captures);
  assert.ok(
    notifications.some((n) => n.name === "tutorial-capture-failed" && n.payload.sessionId === id)
  );
  const { draftId } = await main._stopTutorialSession(id);
  const record = main.read(draftId);
  assert.deepEqual(
    record.events.map((e) => e.seq),
    [1, 3]
  );
  assert.equal(
    record.events.some((e) => e.seq === 2),
    false
  );
  assert.equal(fs.statSync(main.audioPath(draftId)).size, 46);
});

test("startup abort drains admitted shots and removes only its own audio-free session", async (t) => {
  const root = tempRoot(t);
  const shot = deferred();
  const { main } = loadMain(root, async ({ filePath }) => {
    await shot.promise;
    fs.writeFileSync(filePath, "png");
    return { filePath };
  });
  const sibling = path.join(root, "tutorial-sessions", "keep-me");
  fs.mkdirSync(sibling, { recursive: true });
  fs.writeFileSync(path.join(sibling, "recording"), "keep");
  const { id } = main._startTutorialSession(null);
  main._beginTutorialCapture(id);
  const dir = main._tutorialSession.dir;
  const pending = main._captureTutorialShot("manual", id);
  const aborting = main._abortTutorialSessionStart(id);
  assert.equal(main._startTutorialSession(null).code, "busy", "slot held while draining");
  assert.equal(main._appendTutorialAudio(id, Buffer.alloc(2)).success, false);
  shot.resolve();
  await pending;
  assert.equal((await aborting).success, true);
  assert.equal(fs.existsSync(dir), false);
  assert.equal(fs.readFileSync(path.join(sibling, "recording"), "utf8"), "keep");
  const next = main._startTutorialSession(null);
  main._beginTutorialCapture(next.id);
  main._appendTutorialAudio(next.id, Buffer.alloc(2));
  assert.equal((await main._abortTutorialSessionStart(next.id)).code, "invalid_request");
  await main._stopTutorialSession(next.id);
});

test("native listener preserves fragmented click lines, admits a batch and rejects old child callbacks", (t) => {
  const sourcePath = path.join(__dirname, "../../src/helpers/clickListenerManager.js");
  const module = { exports: {} };
  const localRequire = require("node:module").createRequire(sourcePath);
  vm.runInNewContext(fs.readFileSync(sourcePath, "utf8"), {
    module,
    require: (name) => (name === "./debugLogger" ? { warn() {} } : localRequire(name)),
    __dirname: path.dirname(sourcePath),
    process,
    setTimeout,
  });
  const children = [];
  const binaryPath = path.join(__dirname, "../../resources/bin/macos-click-listener");
  t.mock.method(fs, "existsSync", (candidate) => candidate === binaryPath);
  assert.equal(
    module.exports.resolveListenerPath(),
    binaryPath,
    "resolve candidates with the path module"
  );
  const { ClickListenerManager } = module.exports;
  const manager = new ClickListenerManager({
    resolvePath: () => "/fake/listener",
    spawnProcess: () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdout.setEncoding = child.stderr.setEncoding = () => {};
      child.stdin = Object.assign(new EventEmitter(), { write() {}, end() {} });
      child.kill = () => {};
      children.push(child);
      return child;
    },
  });
  const times = [];
  const fallback = [];
  manager.start({
    capture: (at, clockMs) => times.push([at, clockMs]),
    onFallback: (why) => fallback.push(why),
  });
  children[0].stdout.emit("data", "CLICK 12");
  children[0].stdout.emit("data", "34 501\nCLICK 1235\nACCESS denied\n");
  assert.deepEqual(times, [
    [1234, 501],
    [1235, undefined],
  ]);
  assert.deepEqual(fallback, ["accessibility"]);
  manager.start({
    capture: (at, clockMs) => times.push([at, clockMs]),
    onFallback: (why) => fallback.push(why),
  });
  children[0].stdout.emit("data", "CLICK 9999\nACCESS denied\n");
  children[0].emit("error", new Error("stale"));
  children[0].emit("exit", 1);
  assert.deepEqual(times, [
    [1234, 501],
    [1235, undefined],
  ]);
  assert.deepEqual(fallback, ["accessibility"]);
  children[1].stdout.emit("data", "TAP failed\n");
  assert.deepEqual(fallback, ["accessibility", "unavailable"]);
  children[1].emit("exit", 1);
  assert.deepEqual(fallback, ["accessibility", "unavailable", "unavailable"]);
  manager.stop();
});

test("manual default timestamp is fixed on admission rather than screenshot completion", async (t) => {
  let now = 1000;
  t.mock.method(Date, "now", () => now);
  const session = tutorialSession.startTutorialSession({
    audioPath: path.join(tempRoot(t), "narration.wav"),
  });
  now = 1100;
  tutorialSession.appendSessionAudio(session, Buffer.alloc(3200));
  const shot = tutorialSession.captureSessionScreenshot(
    session,
    { source: "manual" },
    async ({ filePath }) => {
      now = 1900;
      fs.writeFileSync(filePath, redPng);
      return { filePath };
    }
  );
  await shot;
  const record = await tutorialSession.finishSession(session);
  assert.equal(record.events[0].t, 100);
  assert.equal(record.endedAt, 1900);
});

test("capture clock excludes mic setup; ending shots still accepts pending PCM", async (t) => {
  const { main, listeners } = loadMain(tempRoot(t), async ({ filePath }) => {
    fs.writeFileSync(filePath, redPng);
    return { filePath };
  });
  const { id } = main._startTutorialSession(null);
  assert.equal(listeners.length, 0);
  assert.equal((await main._captureTutorialShot("manual", id)).success, false);
  const ready = main._beginTutorialCapture(id);
  assert.equal(listeners.length, 1);
  await listeners[0].capture(ready.startedAt + 32);
  main._endTutorialCapture(id);
  assert.equal((await listeners[0].capture(ready.startedAt + 48)).success, false);
  assert.equal(main._appendTutorialAudio(id, Buffer.alloc(1280)).success, true);
  const { draftId } = await main._stopTutorialSession(id);
  const record = main.read(draftId);
  assert.equal(record.events.length, 1);
  assert.equal(record.events[0].tMs, 32);
  assert.equal(record.startedAtMs, ready.startedAt);
  assert.equal(fs.readFileSync(main.audioPath(draftId)).readUInt32LE(40), 1280);
});

test("a stopped draft aligns post-wake screenshots in its basic Markdown", async (t) => {
  const { basicMarkdown, tutorialShots } = require("../../src/helpers/tutorialContent");
  let now = 100_000;
  t.mock.method(Date, "now", () => now);
  const { main, listeners } = loadMain(tempRoot(t), async ({ filePath }) => {
    fs.writeFileSync(filePath, redPng);
    return { filePath };
  });
  const { id } = main._startTutorialSession(null);
  now += 9000; // permission and microphone setup
  const { startedAt } = main._beginTutorialCapture(id);
  now += 3000;
  const pcm = new ArrayBuffer(3 * 32_000);
  assert.equal(main._appendTutorialAudio(id, { pcm, capturedAtMs: startedAt }).success, true);
  now += 3_600_000;
  const wake = now;
  now += 400;
  await listeners[0].capture(now - 100);
  await main._captureTutorialShot("manual", id);
  await listeners[0].capture(startedAt + 2900);
  now = wake + 3000;
  main._endTutorialCapture(id);
  now += 500; // audio IPC drains after the Stop hotkey
  assert.equal(main._appendTutorialAudio(id, { pcm, capturedAtMs: wake }).success, true);
  const { draftId } = await main._stopTutorialSession(id);
  const manifest = main.read(draftId);
  assert.equal(manifest.startedAtMs, startedAt);
  assert.equal(manifest.stoppedAtMs, wake + 3000);
  assert.deepEqual(
    manifest.events.map((e) => [e.seq, e.tMs]),
    [
      [3, 2900],
      [1, 3300],
      [2, 3400],
    ]
  );
  const markdown = basicMarkdown(
    "Before. After.",
    [
      { start: 0, end: 3000, text: "Before." },
      { start: 3000, end: 6000, text: "After." },
    ],
    tutorialShots(manifest)
  );
  assert.match(
    markdown,
    /Before\.\n[^\n]*shot-0003\.png\)\n\nAfter\.\n[^\n]*shot-0001\.png\)\n[^\n]*shot-0002\.png\)$/
  );
  assert.doesNotMatch(markdown, /Screenshots without narration/);
});

test("a failed finalize can be retried on the same session and releases the slot on success", async (t) => {
  const { main } = loadMain(tempRoot(t));
  const { id } = main._startTutorialSession(null);
  main._beginTutorialCapture(id);
  main._appendTutorialAudio(id, Buffer.alloc(128));
  const { writer } = main._tutorialSession.session;
  const finalize = writer.finalize.bind(writer);
  writer.finalize = () => {
    throw Error("ENOSPC /private/path");
  };
  assert.equal((await main._stopTutorialSession(id)).code, "stop_save_failed");
  assert.equal(main._startTutorialSession(null).code, "busy");
  writer.finalize = finalize;
  const { draftId } = await main._stopTutorialSession(id);
  const record = main.read(draftId);
  assert.equal(record.id, id);
  assert.equal(fs.statSync(main.audioPath(draftId)).size, 172);
  assert.equal(main._tutorialSession, null);
});

test("failed startup cleanup releases the slot and retains only its own residual directory", async (t) => {
  const { main } = loadMain(tempRoot(t));
  const { id } = main._startTutorialSession(null);
  const dir = main._tutorialSession.dir;
  const remove = fs.rmSync;
  t.mock.method(fs, "rmSync", (target, opts) => {
    if (target === dir) throw Error("busy");
    return remove(target, opts);
  });
  assert.equal((await main._abortTutorialSessionStart(id)).success, false);
  assert.equal(main._tutorialSession, null);
  const next = main._startTutorialSession(null);
  assert.equal(next.success, true);
  await main._abortTutorialSessionStart(next.id);
});

test("reopened draft keeps a no-audio boundary in monotonic capture order across rollback", async (t) => {
  const { tutorialShots } = require("../../src/helpers/tutorialContent");
  let wall = 100_000;
  let clock = 50_000;
  t.mock.method(Date, "now", () => wall);
  t.mock.method(captureClock, "nowMs", () => clock);
  const { main, listeners } = loadMain(tempRoot(t), async ({ filePath }) => {
    fs.writeFileSync(filePath, redPng);
    return {};
  });
  const { id } = main._startTutorialSession(null);
  main._beginTutorialCapture(id);
  main._appendTutorialAudio(id, { pcm: Buffer.alloc(32000), capturedAtMs: wall, clockMs: clock });
  wall += 1250;
  clock += 1250;
  const early = [wall, clock];
  wall -= 1500; // below session start, even though this capture is later
  clock += 1000;
  await listeners[0].capture(wall, clock);
  await listeners[0].capture(...early); // delayed native line
  clock += 100;
  wall += 100;
  await listeners[0].capture(wall, clock);
  await main._captureTutorialShot("manual", id);
  const { draftId } = await main._stopTutorialSession(id);
  const manifest = main.read(draftId);
  assert.deepEqual(
    manifest.events.map((e) => [e.seq, e.tMs, e.capturedAtMs, e.clockMs]),
    [
      [2, 1000, 101250, 51250],
      [1, 1000, 99750, 52250],
      [3, 1000, 99850, 52350],
      [4, 1000, 99850, 52350],
    ]
  );
  assert.deepEqual(
    tutorialShots(manifest).map((e) => e.seq),
    [2, 3, 4]
  );
});

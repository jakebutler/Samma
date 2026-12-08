const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { EventEmitter } = require("node:events");
const { TutorialDrafts, TutorialError } = require("../../src/helpers/tutorialDrafts");
const { TutorialRecorder } = require("../../src/helpers/tutorialRecorder");

const settings = { whisperModel: "base", writerModel: "writer", language: null };
const finalSettings = { ...settings, language: "de" };
const turn = () => new Promise((done) => setImmediate(done));
function setup(t, adapters = {}) {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "samma-t2-"));
  t.after(() => fs.rmSync(userData, { recursive: true, force: true }));
  const root = path.join(userData, "tutorial-sessions");
  let owner = "owner-A";
  const changes = [],
    diagnostics = [];
  const make = () =>
    new TutorialDrafts({
      root,
      getOwner: () => owner,
      changed: (...args) => changes.push(args),
      diagnose: (...args) => diagnostics.push(args),
      ...adapters,
    });
  const drafts = make();
  const sender = Object.assign(new EventEmitter(), { isDestroyed: () => false, send() {} });
  const listener = {
    start(opts) {
      this.options = opts;
    },
    stop() {
      this.stopped = true;
    },
  };
  const recorder = new TutorialRecorder({
    drafts,
    access: () => ({ granted: true }),
    listener,
    capture: async ({ filePath }) => {
      fs.writeFileSync(filePath, Buffer.from([1, 2, 3]), { mode: 0o600 });
      return { nearUniform: true };
    },
    notify() {},
  });
  const start = (bytes = 32) => {
    const r = recorder.start(settings, sender);
    assert.equal(r.success, true);
    assert.equal(recorder.begin(r.id, sender).success, true);
    if (bytes) assert.equal(recorder.audio(r.id, Buffer.alloc(bytes, 7), sender).success, true);
    return r.id;
  };
  const seal = async (opts = {}) => {
    const id = start(opts.bytes);
    if (opts.shot) await recorder.shot(id, "manual");
    await recorder.lost(); // Held for an explicit retry, including in the next process.
    return id;
  };
  return {
    drafts,
    make,
    root,
    userData,
    sender,
    listener,
    recorder,
    changes,
    diagnostics,
    start,
    seal,
    scope(next) {
      owner = next;
      recorder.scopeChanged();
    },
  };
}
const transcript = {
  text: "Synthetic narration",
  segments: [{ start: 0, end: 1, text: "Synthetic narration" }],
  basicMarkdown: "Synthetic narration",
};
const output = { resultKind: "basic", markdown: "Synthetic narration", images: [] };

test("fresh service enumerates scoped stopped manifests, stable order and logical bytes from disk", async (t) => {
  const h = setup(t);
  const a = await h.seal({ shot: true });
  const b = await h.seal();
  const ma = h.drafts.storage.manifest(a),
    mb = h.drafts.storage.manifest(b);
  h.drafts.storage.putManifest({
    ...mb,
    startedAtMs: ma.startedAtMs,
    stoppedAtMs: ma.stoppedAtMs,
    durationMs: ma.durationMs,
  });
  const files = fs.readdirSync(path.join(h.root, a));
  const bytes = files.reduce((n, f) => n + fs.statSync(path.join(h.root, a, f)).size, 0);
  h.scope("owner-B");
  const other = await h.seal();
  h.scope(null);
  const guest = await h.seal();
  h.scope("owner-A");
  for (const id of [other, guest]) {
    assert.deepEqual(await h.drafts.run({ draftId: id, mode: "retry" }), {
      success: false,
      code: "not_found",
    });
    assert.equal((await h.drafts.discard({ draftId: id })).code, "not_found");
  }
  const fresh = h.make(),
    list = fresh.list();
  assert.deepEqual(
    list.drafts.map((x) => x.id),
    [a, b].sort()
  );
  const row = list.drafts.find((x) => x.id === a);
  assert.equal(row.bytes, bytes);
  assert.equal(row.recordingInterrupted, true);
  assert.deepEqual(row.actions, ["retry", "discard"]);
  assert.deepEqual(fresh.storage.manifest(a), ma);
  assert.deepEqual(ma.settings, settings);
  assert.deepEqual(
    ma.events.map((e) => [e.seq, e.file, e.source, e.nearUniform]),
    [[1, "shot-0001.png", "manual", true]]
  );
  for (const name of files) assert.equal(fs.statSync(path.join(h.root, a, name)).mode & 0o077, 0);
  h.scope(null);
  assert.deepEqual(
    fresh.list().drafts.map((x) => x.id),
    [guest]
  );
  assert.ok(h.changes.every((args) => args.length === 0));
});

test("partial and malformed siblings stay untouched; missing or linked originals are discard-only", async (t) => {
  const h = setup(t);
  const good = await h.seal();
  const broken = await h.seal({ shot: true });
  const escaped = await h.seal();
  const link = path.join(h.root, escaped, "narration.wav");
  fs.unlinkSync(link);
  fs.symlinkSync(path.join(h.root, good, "narration.wav"), link);
  fs.unlinkSync(path.join(h.root, broken, "shot-0001.png"));
  for (const value of [
    "{",
    JSON.stringify({ ...h.drafts.storage.manifest(good), version: 2 }),
    null,
  ]) {
    const id = randomUUID(),
      dir = path.join(h.root, id);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, ".draft.json.partial.tmp"), "saved");
    if (value) fs.writeFileSync(path.join(dir, "draft.json"), value);
  }
  fs.symlinkSync(path.join(h.root, good), path.join(h.root, randomUUID()));
  fs.mkdirSync(path.join(h.root, "pre-feature-recording"));
  const fresh = h.make();
  fresh.recover();
  assert.equal(fresh.list().drafts.length, 3);
  for (const id of [broken, escaped]) {
    const row = fresh.list().drafts.find((x) => x.id === id);
    assert.deepEqual(row.actions, ["discard"]);
    assert.equal(row.failure.code, "input_missing");
    assert.equal((await fresh.run({ draftId: id, mode: "retry" })).code, "input_missing");
    assert.equal((await fresh.discard({ draftId: id })).success, true);
  }
  assert.ok(fs.existsSync(path.join(h.root, good, "narration.wav")));
  assert.ok(h.diagnostics.some(([, code]) => code === "invalid_manifest"));
  const held = h.root + "-held";
  fs.renameSync(h.root, held);
  fs.symlinkSync(held, h.root);
  assert.equal(fresh.list().success, false);
  assert.equal(h.recorder.start(settings, h.sender).success, false);
  assert.equal((await fresh.discard({ draftId: good })).success, false);
});

test("unreadable per-draft files preserve other rows while publication lookup failures fail the list", async (t) => {
  const h = setup(t);
  const good = await h.seal();
  const unreadable = await h.seal();
  const stat = fs.lstatSync;
  const fault = t.mock.method(fs, "lstatSync", (file, ...args) => {
    if (file === path.join(h.root, unreadable, "output.json"))
      throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    return stat(file, ...args);
  });
  assert.deepEqual(
    h.drafts.list().drafts.map((row) => row.id),
    [good]
  );
  assert.ok(h.diagnostics.some(([id, code]) => id === unreadable && code === "unreadable_draft"));
  fault.mock.restore();
  assert.equal(h.drafts.list().drafts.length, 2);
  t.mock.method(h.drafts, "lookupPublication", () => {
    throw Error("unavailable");
  });
  assert.deepEqual(h.drafts.list(), { success: false, code: "note_save_failed", stage: "save" });
});

test("failed Stop, including after rename, cannot expose the recording before its sync; retry keeps snapshot and schedules once", async (t) => {
  let attempts = 0;
  const h = setup(t, {
    generate() {
      attempts++;
      throw new TutorialError("transcription_failed", "transcribe");
    },
  });
  const id = h.start();
  const rename = fs.renameSync,
    sync = fs.fsyncSync;
  let renamed = false;
  t.mock.method(fs, "renameSync", (from, to) => {
    rename(from, to);
    if (to.endsWith("draft.json")) renamed = true;
  });
  const fault = t.mock.method(fs, "fsyncSync", (fd) => {
    if (renamed) throw Error("ENOSPC private");
    sync(fd);
  });
  const stop = h.recorder.stop(id, finalSettings, h.sender);
  assert.equal(h.recorder.stop(id, settings, h.sender), stop);
  assert.deepEqual(await stop, { success: false, code: "stop_save_failed" });
  assert.equal(h.recorder.status(h.sender).canRetrySave, true);
  assert.equal(h.recorder.start(settings, h.sender).code, "busy");
  assert.deepEqual(h.drafts.list().drafts, []);
  assert.equal((await h.drafts.discard({ draftId: id })).code, "not_found");
  assert.equal(attempts, 0);
  fault.mock.restore();
  const r = await h.recorder.stop(id, settings, new EventEmitter());
  assert.deepEqual(r, { success: true, draftId: id });
  await h.recorder.stop(id, settings, h.sender);
  await turn();
  const fresh = h.make();
  fresh.recover();
  assert.deepEqual(fresh.storage.manifest(id).settings, finalSettings);
  assert.equal(attempts, 1);
  assert.equal(h.recorder.status().state, "idle");
});

test("renderer document loss drains admitted capture and saves received samples using Start settings", async (t) => {
  let calls = 0;
  const h = setup(t, {
    generate() {
      calls++;
    },
  });
  const gate = Promise.withResolvers();
  const capture = h.recorder.capture;
  h.recorder.capture = async (options) => {
    await gate.promise;
    return capture(options);
  };
  const id = h.start(),
    shot = h.listener.options.capture(Date.now());
  h.sender.emit("did-start-navigation", { isMainFrame: false, isSameDocument: false });
  h.sender.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true });
  assert.equal(h.recorder.status().state, "recording");
  h.sender.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
  assert.equal(h.recorder.status().state, "stopping");
  assert.equal(h.listener.stopped, true);
  assert.equal((await h.recorder.shot(id, "manual")).success, false);
  h.sender.emit("destroyed");
  assert.equal(h.drafts.list().drafts.length, 0);
  gate.resolve();
  await shot;
  await turn();
  const m = h.make().storage.manifest(id);
  assert.equal(m.phase, "ready");
  assert.deepEqual(m.settings, settings);
  assert.equal(m.events.length, 1);
  assert.equal(m.audioBytes, 76);
  assert.equal(m.recordingInterrupted, true);
  assert.equal(calls, 0);
  assert.equal(h.sender.listenerCount("destroyed"), 0);
});

test("Cmd+Q waits for renderer tail and durable Stop, serializes requests, leaves a ready recording", async (t) => {
  let generation = 0;
  const h = setup(t, {
    generate() {
      generation++;
    },
  });
  const id = h.start(),
    messages = [];
  h.sender.send = (...args) => messages.push(args);
  let exited = false;
  const q = h.recorder.prepareQuit().then((result) => {
    exited = result.success;
    return result;
  });
  const duplicate = h.recorder.prepareQuit();
  assert.deepEqual(messages, [["tutorial-flush-requested", { sessionId: id }]]);
  await turn();
  assert.equal(exited, false);
  h.recorder.end(id, h.sender);
  h.recorder.audio(id, Buffer.alloc(18), h.sender);
  assert.equal((await h.recorder.stop(id, finalSettings, h.sender)).success, true);
  assert.equal((await q).success, true);
  assert.equal((await duplicate).success, true);
  const fresh = h.make();
  fresh.recover();
  assert.equal(fresh.storage.manifest(id).audioBytes, 94);
  assert.deepEqual(fresh.storage.manifest(id).settings, finalSettings);
  assert.equal(fresh.list().drafts[0].phase, "ready");
  assert.equal(generation, 0);
});

test("Cmd+Q seals received media when the live renderer never answers", async (t) => {
  const h = setup(t);
  const id = h.start();
  await h.listener.options.capture(h.recorder.live.session.startedAt - 60_000);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const quitting = h.recorder.prepareQuit();
  t.mock.timers.tick(10_000);
  assert.equal((await quitting).success, true);
  const draft = h.make().storage.manifest(id);
  assert.equal(draft.audioBytes, 76);
  assert.equal(draft.events.length, 1);
  assert.ok(draft.events[0].tMs >= 0);
  assert.equal(draft.recordingInterrupted, true);
  assert.equal(h.recorder.live, null);
});

test("quit seal failure cancels quit; a reattached owner may abandon only that unsealed session; failed deletion is retryable", async (t) => {
  const h = setup(t);
  const keep = await h.seal();
  const id = h.start();
  assert.equal(h.recorder.abandon(id).code, "busy");
  const q = h.recorder.prepareQuit();
  t.mock.method(h.drafts.storage, "seal", () => {
    throw Error("disk");
  });
  await h.recorder.stop(id, settings, h.sender);
  assert.equal((await q).code, "stop_save_failed");
  assert.equal(h.recorder.quitting, false);
  h.sender.emit("render-process-gone");
  h.scope(null);
  assert.equal(h.recorder.status().state, "idle");
  assert.equal(h.recorder.abandon(id).code, "not_found");
  h.scope("owner-A");
  assert.equal(h.recorder.status(new EventEmitter()).canRetrySave, true);
  const fault = t.mock.method(h.drafts.storage, "remove", () => {
    throw Error("denied");
  });
  assert.deepEqual(h.recorder.abandon(id), { success: false, code: "discard_failed" });
  assert.equal(h.recorder.status().canRetrySave, true);
  fault.mock.restore();
  assert.equal(h.recorder.abandon(id).success, true);
  assert.equal(h.recorder.status().state, "idle");
  assert.ok(!fs.existsSync(path.join(h.root, id)));
  assert.ok(fs.existsSync(path.join(h.root, keep)));
});

test("duplicates join a single generation slot; mismatched actions are busy and switching away then back cancels publication", async (t) => {
  const started = Promise.withResolvers(),
    resume = Promise.withResolvers();
  let publishes = 0;
  const h = setup(t, {
    async generate(ctx) {
      started.resolve();
      await resume.promise;
      ctx.checkpointOutput(output);
    },
    publish() {
      publishes++;
    },
  });
  const id = await h.seal(),
    other = await h.seal();
  const run = h.drafts.run({ draftId: id, mode: "retry" });
  await started.promise;
  assert.equal(h.drafts.run({ draftId: id, mode: "retry" }), run);
  assert.deepEqual(h.drafts.list().drafts.find((x) => x.id === id).actions, []);
  for (const action of [
    h.drafts.discard({ draftId: id }),
    h.drafts.run({ draftId: id, mode: "basic" }),
    h.drafts.run({ draftId: other, mode: "retry" }),
  ])
    assert.equal((await action).code, "busy");
  h.scope("owner-B");
  assert.equal((await h.drafts.run({ draftId: id, mode: "retry" })).code, "not_found");
  h.scope("owner-A");
  resume.resolve();
  assert.equal((await run).code, "not_found");
  assert.equal(publishes, 0);
  assert.equal(
    h
      .make()
      .list()
      .drafts.find((x) => x.id === id).phase,
    "transcribing"
  );
  assert.ok(!fs.existsSync(path.join(h.root, id, "output.json")));
});

test("publication waiting on a rotated bearer is cancelled by another owner or sign-out, including a quick return", async (t) => {
  for (const nextOwner of ["owner-B", null]) {
    let owner = "owner-A";
    const inModel = Promise.withResolvers();
    const finish = Promise.withResolvers();
    const h = setup(t, {
      getOwner: () => owner,
      isRotating: (expected) => owner === undefined && expected === "owner-A",
      async generate(ctx) {
        inModel.resolve();
        await finish.promise;
        ctx.checkpointTranscript(transcript);
        ctx.checkpointOutput(output);
      },
    });
    const publish = t.mock.fn();
    h.drafts.publish = publish;
    const id = await h.seal();
    const result = h.drafts.run({ draftId: id, mode: "retry" });
    await inModel.promise;
    owner = undefined;
    finish.resolve();
    await turn();
    assert.equal(publish.mock.callCount(), 0);
    owner = nextOwner;
    h.recorder.scopeChanged();
    assert.deepEqual(h.drafts.list().drafts, []);
    assert.deepEqual(await h.drafts.run({ draftId: id, mode: "retry" }), {
      success: false,
      code: "not_found",
    });
    owner = "owner-A";
    h.recorder.scopeChanged();
    assert.deepEqual(await result, { success: false, code: "not_found" });
    assert.equal(publish.mock.callCount(), 0);
    assert.equal(h.drafts.list().drafts[0].hasTranscript, true);
  }
});

test("writer checkpoints survive restart and durable output skips inference on retry with missing raw narration", async (t) => {
  const b = new Map();
  let generation = 0;
  const h = setup(t, {
    lookupPublication: (id) => b.get(id) ?? { state: "absent" },
    generate(ctx) {
      generation++;
      if (!ctx.transcript) ctx.checkpointTranscript(transcript);
      ctx.setPhase("writing");
      if (ctx.mode === "retry") throw new TutorialError("writer_model_missing", "write");
      ctx.checkpointOutput(output);
    },
    publish() {
      throw new TutorialError("export_failed", "export");
    },
  });
  const id = await h.seal();
  assert.equal((await h.drafts.run({ draftId: id, mode: "basic" })).code, "invalid_request");
  assert.equal((await h.drafts.run({ draftId: id, mode: "retry" })).code, "writer_model_missing");
  const fresh = h.make();
  const row = fresh.list().drafts[0];
  assert.deepEqual(row.actions, ["retry", "chooseWriter", "saveBasic", "discard"]);
  assert.equal(row.hasTranscript, true);
  assert.equal((await fresh.run({ draftId: id, mode: "basic" })).code, "export_failed");
  fs.unlinkSync(path.join(h.root, id, "narration.wav"));
  const retry = h.make();
  retry.publish = (ctx) => {
    assert.equal(ctx.output.markdown, output.markdown);
    b.set(id, { state: "live", noteId: 42 });
    return { noteId: 42, resultKind: "basic" };
  };
  assert.deepEqual(await retry.run({ draftId: id, mode: "retry" }), {
    success: true,
    noteId: 42,
    resultKind: "basic",
  });
  assert.equal(generation, 2);
  assert.deepEqual(retry.list().drafts, []);
  assert.ok(!fs.existsSync(path.join(h.root, id)));
});

test("invalid checkpoints rebuild, scoped overrides are stamped and failed validation never changes settings", async (t) => {
  let allowed = false,
    stage = "transcribe";
  const h = setup(t, {
    validateModel: () => allowed,
    generate(ctx) {
      if (stage === "transcribe")
        throw new TutorialError("transcription_model_missing", "transcribe");
      if (ctx.manifest.settings.whisperModel === "new") assert.equal(ctx.transcript, null);
      ctx.checkpointTranscript(transcript);
      ctx.setPhase("writing");
      throw new TutorialError("writer_model_missing", "write");
    },
  });
  const id = await h.seal();
  const run = (override) =>
    h.drafts.run({ draftId: id, mode: "retry", ...(override && { override }) });
  await run();
  const override = { stage: "transcribe", modelId: "new" };
  assert.equal((await run(override)).code, "transcription_model_missing");
  assert.deepEqual(h.drafts.storage.manifest(id).settings, settings);
  assert.equal((await run({ stage: "write", modelId: "other" })).code, "invalid_request");
  const file = path.join(h.root, id, "transcript.json");
  fs.writeFileSync(file, JSON.stringify({ ...transcript, draftId: randomUUID(), version: 1 }));
  fs.writeFileSync(path.join(h.root, id, "output.json"), "{");
  allowed = true;
  stage = "write";
  await run(override);
  assert.equal(h.drafts.storage.manifest(id).settings.whisperModel, "new");
  const before = fs.readFileSync(file);
  h.drafts.generate = (ctx) => {
    assert.ok(ctx.transcript);
    throw new TutorialError("writing_failed", "write");
  };
  await run({ stage: "write", modelId: "writer2" });
  assert.deepEqual(fs.readFileSync(file), before);
  assert.equal(h.drafts.storage.manifest(id).settings.writerModel, "writer2");
});

test("binding lookup failures fail closed, tombstones/removed rows allow discard only, live restore retries export without inference", async (t) => {
  let binding = { state: "absent" },
    cleanup = 0;
  const h = setup(t, {
    lookupPublication() {
      if (!binding) throw Error("unavailable");
      return binding;
    },
    discardUnpublished() {
      cleanup++;
    },
  });
  const id = await h.seal();
  binding = null;
  assert.equal(h.drafts.list().success, false);
  assert.equal((await h.drafts.discard({ draftId: id })).success, false);
  assert.equal(h.drafts.storage.manifest(id).phase, "ready");
  for (binding of [{ state: "tombstoned", noteId: 4 }, { state: "removed" }]) {
    assert.deepEqual(h.drafts.list().drafts[0].actions, ["discard"]);
    assert.equal((await h.drafts.run({ draftId: id, mode: "retry" })).code, "note_deleted");
  }
  binding = { state: "live", noteId: 4 };
  assert.deepEqual(h.drafts.list().drafts[0].actions, ["retry", "discard", "openNote"]);
  const d = h.drafts.discard({ draftId: id });
  assert.equal(h.drafts.discard({ draftId: id }), d);
  assert.equal((await d).success, true);
  assert.equal((await h.drafts.discard({ draftId: id })).success, true);
  assert.equal(cleanup, 0);
  h.scope(null);
  assert.equal((await h.drafts.discard({ draftId: id })).code, "not_found");
});

test("zero samples remain a recoverable no-speech recording; malformed run and reveal parameters never reach adapters", async (t) => {
  const h = setup(t, {
    generate() {
      assert.fail("empty audio must never reach inference");
    },
  });
  const id = await h.seal({ bytes: 0 });
  assert.equal((await h.drafts.run({ draftId: id, mode: "retry" })).code, "no_speech");
  assert.deepEqual(h.drafts.list().drafts[0].actions, ["retry", "chooseTranscriber", "discard"]);
  for (const r of [
    null,
    { draftId: "../etc", mode: "retry" },
    { draftId: id, mode: "retry", record: {} },
    { draftId: id, mode: "retry", override: { stage: "transcribe", modelId: "../file" } },
  ])
    assert.equal((await h.drafts.run(r)).code, "invalid_request");
  for (const r of [null, { noteId: "42" }, { noteId: 42, path: "/elsewhere" }])
    assert.equal((await h.drafts.reveal(r)).code, "invalid_request");
  assert.equal((await h.drafts.reveal({ noteId: 42 })).code, "not_found");
});

test("reveal uses only the visible completed binding and a contained package directory; cleanup after completion retries without generation", async (t) => {
  let packageId, note, shown;
  const h = setup(t, {
    lookupPublication: () => note ?? { state: "absent" },
    generate(ctx) {
      ctx.checkpointOutput(output);
    },
    publish() {
      note = { state: "live", noteId: 7 };
      return { noteId: 7, resultKind: "basic" };
    },
    resolveExport: (id, owner) => (id === 7 && owner === "owner-A" ? packageId : null),
    showDirectory: (dir) => {
      shown = dir;
      return "";
    },
  });
  packageId = await h.seal();
  const dir = path.join(h.userData, "tutorial-exports", packageId);
  fs.mkdirSync(dir, { recursive: true });
  assert.equal((await h.drafts.reveal({ noteId: 7 })).code, "not_found");
  t.mock.method(h.drafts.storage, "retire", () => {
    throw Error("disk");
  });
  assert.equal((await h.drafts.run({ draftId: packageId, mode: "retry" })).success, true);
  assert.equal(h.drafts.list().drafts.length, 0);
  assert.equal(h.drafts.storage.manifest(packageId).phase, "completed");
  const fresh = h.make();
  fresh.recover();
  assert.ok(!fs.existsSync(path.join(h.root, packageId)));
  assert.equal((await fresh.reveal({ noteId: 7 })).success, true);
  assert.equal(shown, dir);
  h.scope("owner-B");
  assert.equal((await fresh.reveal({ noteId: 7 })).code, "not_found");
  h.scope("owner-A");
  fs.rmdirSync(dir);
  fs.symlinkSync(h.userData, dir);
  assert.equal((await fresh.reveal({ noteId: 7 })).code, "not_found");
});

test("failure deleting a retired tree after its manifest disappears is retried only by the owning scope", async (t) => {
  const h = setup(t);
  const id = await h.seal();
  const finish = h.drafts.storage.finishRetired.bind(h.drafts.storage);
  h.drafts.storage.finishRetired = (draftId, owner) => {
    const dir = h.drafts.storage.retiredPath(draftId, owner);
    fs.unlinkSync(path.join(dir, "draft.json"));
    throw Error("disk");
  };
  assert.equal((await h.drafts.discard({ draftId: id })).code, "discard_failed");
  h.drafts.storage.finishRetired = finish;
  const dir = h.drafts.storage.retiredPath(id, "owner-A");
  h.scope("owner-B");
  await h.make().recover();
  assert.ok(fs.existsSync(path.join(dir, "narration.wav")));
  assert.equal((await h.drafts.discard({ draftId: id })).code, "not_found");
  h.scope("owner-A");
  assert.ok(!fs.existsSync(dir));
});

test("missing checkpoint prerequisites and package-only replay use verified inputs; stale callbacks cannot write again", async (t) => {
  let verified = false,
    heldContext;
  const binding = new Map();
  const h = setup(t, {
    lookupPublication: (id) => binding.get(id) ?? { state: "absent" },
    hasVerifiedPackage: () => verified,
    generate(ctx) {
      heldContext = ctx;
      ctx.checkpointTranscript(transcript);
      const file = ctx.manifest.events[0].file;
      ctx.checkpointOutput({
        ...output,
        markdown: `![step](tutorial-${ctx.manifest.id}-assets/${file})`,
        images: [file],
      });
    },
    publish(ctx) {
      if (!verified) throw new TutorialError("note_save_failed", "save");
      binding.set(ctx.manifest.id, { state: "live", noteId: 10 });
      return { resultKind: "basic", noteId: 10 };
    },
  });
  const id = await h.seal({ shot: true });
  await h.drafts.run({ draftId: id, mode: "retry" });
  fs.unlinkSync(path.join(h.root, id, "shot-0001.png"));
  assert.equal(h.drafts.list().drafts[0].failure.code, "input_missing");
  assert.throws(() => heldContext.checkpointOutput(output), { code: "not_found" });
  verified = true;
  assert.equal((await h.make().run({ draftId: id, mode: "retry" })).success, true);
});

test("startup initializes the DB adapter before cleanup; an interrupted unpublished-package discard awaits verified cleanup", async (t) => {
  const waiting = Promise.withResolvers(),
    entered = Promise.withResolvers();
  let lookupOk = false,
    removed = 0;
  const h = setup(t, {
    lookupPublication() {
      if (!lookupOk) throw Error("db unavailable");
      return { state: "absent" };
    },
    async discardUnpublished(id, owner, guard) {
      entered.resolve();
      await waiting.promise;
      guard();
      removed++;
    },
  });
  const id = await h.seal();
  const m = h.drafts.storage.manifest(id);
  h.drafts.storage.putManifest({ ...m, phase: "discarded" });
  await h.make().recover();
  assert.ok(fs.existsSync(path.join(h.root, id)));
  lookupOk = true;
  const fresh = h.make(),
    recovery = fresh.recover();
  await entered.promise;
  assert.ok(fs.existsSync(path.join(h.root, id)));
  const same = fresh.discard({ draftId: id });
  waiting.resolve();
  await recovery;
  assert.equal((await same).success, true);
  assert.equal(removed, 1);
  assert.ok(!fs.existsSync(path.join(h.root, id)));
});

test("failed notification delivery cannot fail Stop or cause duplicate inference", async (t) => {
  let calls = 0;
  const h = setup(t, {
    changed: () => {
      throw Error("window closed");
    },
    generate: () => {
      calls++;
      throw new TutorialError("transcription_failed", "transcribe");
    },
  });
  const id = h.start();
  assert.deepEqual(await h.recorder.stop(id, settings, h.sender), { success: true, draftId: id });
  assert.deepEqual(await h.recorder.stop(id, settings, h.sender), { success: true, draftId: id });
  await turn();
  assert.equal(calls, 1);
  assert.equal(h.make().storage.manifest(id).failure.code, "transcription_failed");
});

test("erasure barrier drains scoped work and recorder, refuses new admission, and releases after the caller finishes", async (t) => {
  const hold = Promise.withResolvers(),
    running = Promise.withResolvers();
  let checkpoint;
  const h = setup(t, {
    async generate(ctx) {
      checkpoint = () => ctx.checkpointOutput(output);
      running.resolve();
      await hold.promise;
      checkpoint();
    },
  });
  const id = await h.seal(),
    run = h.drafts.run({ draftId: id, mode: "retry" });
  await running.promise;
  const recording = h.start();
  let drained = false;
  const erase = h.drafts.withOperationsPaused("owner-A", async () => {
    await h.recorder.drainForErase("owner-A");
    drained = true;
    assert.equal(h.recorder.start(settings, h.sender).code, "busy");
    assert.equal(h.drafts.run({ draftId: id, mode: "retry" }).code, "busy");
    assert.equal(h.drafts.storage.manifest(recording).ownerAccountId, "owner-A");
  });
  await turn();
  assert.equal(drained, false);
  hold.resolve();
  assert.equal((await run).code, "not_found");
  await erase;
  assert.ok(drained);
  assert.throws(checkpoint, { code: "not_found" });
  assert.equal(h.recorder.status().state, "idle");
  assert.equal(h.drafts.isPaused("owner-A"), false);
});

test("active publication observes note deletion or restore and never returns a successful deleted note", async (t) => {
  let binding = { state: "live", noteId: 3 },
    calls = 0;
  const h = setup(t, {
    lookupPublication: () => binding,
    generate: () => assert.fail("bound notes only resume publication"),
    publish() {
      calls++;
      if (calls === 1) binding = { state: "tombstoned", noteId: 3 };
      return { resultKind: "basic", noteId: 3 };
    },
  });
  const id = await h.seal();
  assert.equal((await h.drafts.run({ draftId: id, mode: "retry" })).code, "note_deleted");
  assert.deepEqual(h.make().list().drafts[0].actions, ["discard"]);
  binding = { state: "live", noteId: 3 };
  assert.deepEqual(h.make().list().drafts[0].actions, ["retry", "discard", "openNote"]);
  assert.equal((await h.make().run({ draftId: id, mode: "retry" })).success, true);
});

test("main quit handler prevents repeated Cmd+Q, restores the pill after a failed seal, and tears down only after retry", async (t) => {
  const vm = require("node:vm");
  const source = fs.readFileSync(path.join(__dirname, "../../main.js"), "utf8");
  const start = source.indexOf("  let isShuttingDown = false;");
  const end = source.indexOf("\n}", start);
  const app = new EventEmitter(),
    h = setup(t);
  const id = h.start();
  let stopped = 0,
    shown = 0,
    closed = 0,
    flushes = 0;
  const quit = () => {
    const e = {
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
    };
    app.emit("before-quit", e);
    return e;
  };
  app.quit = quit;
  app.exit = () => closed++;
  h.sender.send = () => flushes++;
  vm.runInNewContext(source.slice(start, end), {
    app,
    ipcHandlers: { tutorialRecorder: h.recorder },
    windowManager: { showControlPanel: () => shown++ },
    managedDevicePolicy: { stop: () => stopped++ },
    updateManager: null,
    performSyncTeardown() {},
    sidecarRegistry: { shutdownAll: () => Promise.resolve() },
    isLiveWindow: () => false,
    meetingAuditLog: null,
    setTimeout: () => {},
  });
  const fault = t.mock.method(h.drafts.storage, "seal", () => {
    throw Error("disk");
  });
  assert.equal(quit().defaultPrevented, true);
  assert.equal(quit().defaultPrevented, true);
  assert.equal(flushes, 1);
  assert.equal(stopped, 0);
  await h.recorder.stop(id, settings, h.sender);
  await turn();
  assert.equal(stopped, 0);
  assert.equal(shown, 1);
  assert.equal(closed, 0);
  fault.mock.restore();
  quit();
  await turn();
  assert.equal(closed, 1);
  assert.equal(stopped, 1);
  assert.equal(h.make().storage.manifest(id).phase, "ready");
});

test("production preload and handler contracts carry scoped IDs, empty invalidations and typed failures", async (t) => {
  const vm = require("node:vm");
  const { registerTutorialIpc } = require("../../src/helpers/tutorialIpc");
  const h = setup(t);
  const handlers = new Map(),
    renderer = new EventEmitter();
  registerTutorialIpc({ handle: (channel, fn) => handlers.set(channel, fn) }, h.recorder, h.drafts);
  renderer.invoke = (channel, ...args) =>
    Promise.resolve(handlers.get(channel)({ sender: h.sender }, ...structuredClone(args)));
  let api;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../../preload.js"), "utf8"), {
    require: () => ({
      contextBridge: { exposeInMainWorld: (_name, value) => (api = value) },
      ipcRenderer: renderer,
    }),
    process,
  });
  assert.equal(api.tutorialSessionGenerate, undefined);
  assert.equal(handlers.has("tutorial-session-generate"), false);
  const start = await api.tutorialSessionStart(settings);
  assert.equal(start.success, true);
  const id = start.id;
  await api.tutorialCaptureBegin(id);
  await api.tutorialSessionAudio(id, new ArrayBuffer(8));
  assert.equal((await api.tutorialSessionCapture(id, "manual")).success, true);
  assert.equal((await api.tutorialSessionStatus()).ownsCapture, true);
  await api.tutorialCaptureEnd(id);
  const stop = await api.tutorialSessionStop(id, settings);
  assert.deepEqual(stop, { success: true, draftId: id });
  await turn();
  const { drafts } = await api.tutorialDraftList();
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0].id, id);
  assert.ok(!JSON.stringify(drafts).includes(h.root));
  assert.equal(
    (await api.tutorialDraftRun({ draftId: id, mode: "retry", path: "elsewhere" })).code,
    "invalid_request"
  );
  assert.equal((await api.tutorialRevealExport({ noteId: 17 })).code, "not_found");
  assert.equal((await api.tutorialSessionAbandon({ sessionId: id })).code, "not_found");
  assert.equal((await api.tutorialDraftDiscard({ draftId: id })).success, true);
  const payloads = [];
  const off = api.onTutorialDraftsChanged((...payload) => payloads.push(payload));
  renderer.emit("tutorial-drafts-changed", { sender: "private" }, { noteText: "private" });
  off();
  renderer.emit("tutorial-drafts-changed", {});
  assert.deepEqual(payloads, [[]]);
});

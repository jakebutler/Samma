const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { createDb } = require("./harness/db");
const { getUserDataDir } = require("./harness/electronStub");
const DatabaseManager = require("../../src/helpers/database");
const { createNoteFilesSync } = require("../../src/helpers/noteFilesSync");
const { registerTutorialIpc } = require("../../src/helpers/tutorialIpc");
const { TutorialRecorder } = require("../../src/helpers/tutorialRecorder");
const { TutorialDrafts } = require("../../src/helpers/tutorialDrafts");
const { TutorialPublication } = require("../../src/helpers/tutorialPublication");
const { createTutorialGeneration } = require("../../src/helpers/tutorialGeneration");

const shots = [
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC",
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC",
].map((s) => Buffer.from(s, "base64"));
const narration = ["Select the black tile.", "Select the white tile."];
const spokenWithoutShot = "Now leave the screen unchanged.";

test("two default tutorials survive a writer failure, a relaunch and duplicate basic save with independent portable exports", async (t) => {
  let db = createDb(t);
  if (!db) return;
  const profile = getUserDataDir();
  const counts = { whisper: 0, writer: 0, modelChecks: 0 };
  const added = [];
  let which = 0;
  let renewing = false;
  let revealed;
  function open() {
    db.setActiveAccountId("owner");
    const sender = new EventEmitter();
    const ipc = new Map();
    let publication;
    const sync = createNoteFilesSync({
      getDatabase: () => db,
      getSpeakerMappings: () => ({}),
      getTutorialAssets: (note) => publication.getTutorialAssets(note),
    });
    const available = () => {
      counts.modelChecks++;
      return true;
    };
    const drafts = new TutorialDrafts({
      root: path.join(profile, "tutorial-sessions"),
      getOwner: () => (renewing ? undefined : db.activeAccountId),
      isRotating: (owner) => renewing && owner === db.activeAccountId,
      lookupPublication: (id, owner) => db.lookupTutorialPublication(id, owner),
      publish: (ctx) => publication.publish(ctx),
      resolveExport: (id, owner) => publication.resolveExport(id, owner),
      readImage: (request) => publication.readImage(request),
      showDirectory: (dir) => {
        revealed = dir;
        return "";
      },
      ...createTutorialGeneration({
        whisper: {
          getModelPath: () => "/local/base.bin",
          isModelDownloaded: available,
          transcribeLocalWhisper(wav) {
            counts.whisper++;
            assert.equal(wav.readUInt32LE(40), 32000);
            return {
              success: true,
              text: narration[which] + " " + spokenWithoutShot,
              segments: [
                { start: 0, end: 500, text: narration[which] },
                { start: 600, end: 1000, text: spokenWithoutShot },
              ],
            };
          },
        },
        writer: {
          processText(material) {
            counts.writer++;
            if (which === 1) throw Error("scratch writer failure");
            return material;
          },
        },
        models: { isModelDownloaded: available },
        vadOptions: () => ({}),
        policy: {
          authorize: () => ({ signal: new AbortController().signal }),
          assertCurrent() {},
          runWithLease: (_, work) => work(),
          release() {},
        },
      }),
    });
    publication = new TutorialPublication({
      database: db,
      drafts,
      mirror: () => sync,
      noteAdded: (note) => added.push(note.id),
    });
    publication.start();
    drafts.recover();
    const recorder = new TutorialRecorder({
      drafts,
      warningStore: db,
      access: () => ({ granted: true }),
      listener: { start() {}, stop() {} },
      notify() {},
      async capture({ filePath }) {
        fs.writeFileSync(filePath, shots[which]);
        return { filePath };
      },
    });
    registerTutorialIpc({ handle: (channel, fn) => ipc.set(channel, fn) }, recorder, drafts);
    return { sync, recorder, call: (channel, payload) => ipc.get(channel)({ sender }, payload) };
  }
  let app = open();
  const settings = { whisperModel: "base", writerModel: "scratch-writer", language: "en" };
  async function record() {
    const { id } = await app.call("tutorial-session-start", { settings });
    assert.equal((await app.call("tutorial-capture-begin", { sessionId: id })).success, true);
    assert.equal(
      (await app.call("tutorial-session-audio", { sessionId: id, pcmChunk: Buffer.alloc(32000) }))
        .success,
      true
    );
    assert.equal(
      (await app.call("tutorial-session-capture", { sessionId: id, source: "manual" })).success,
      true
    );
    const stop = () => app.call("tutorial-session-stop", { sessionId: id, settings });
    if (which === 0) {
      renewing = true;
      assert.equal((await app.recorder.shot(id, "manual")).code, "not_found");
    }
    const stopped = await Promise.all([stop(), stop()]);
    assert.deepEqual(stopped, [
      { success: true, draftId: id },
      { success: true, draftId: id },
    ]);
    if (renewing) {
      assert.equal((await app.call("tutorial-session-status")).code, "not_found");
      renewing = false;
      app.recorder.scopeChanged();
    }
    // Join the main-owned first attempt. The backends count every invocation.
    const result = await app.call("tutorial-draft-run", { draftId: id, mode: "retry" });
    return { id, result };
  }
  const first = await record();
  assert.equal(first.result.resultKind, "rewritten", JSON.stringify(first.result));
  assert.equal((await app.call("tutorial-session-status")).captureWarningId, first.id);
  which = 1;
  const second = await record();
  assert.deepEqual(second.result, { success: false, stage: "write", code: "writing_failed" });
  function restart() {
    app.sync.disable();
    db.db.close();
    db = new DatabaseManager();
    app = open();
    t.after(() => {
      if (db.db.open) db.db.close();
    });
  }
  restart();
  const before = { ...counts };
  const list = await app.call("tutorial-draft-list");
  assert.equal(list.drafts.length, 1);
  assert.equal(list.drafts[0].id, second.id);
  assert.ok(list.drafts[0].actions.includes("saveBasic"));
  const mirrorDir = path.join(profile, "scratch-mirror");
  await app.sync.enable(mirrorDir);
  const basic = () => app.call("tutorial-draft-run", { draftId: second.id, mode: "basic" });
  const [saved, duplicate] = await Promise.all([basic(), basic()]);
  assert.equal(saved.resultKind, "basic", JSON.stringify(saved));
  assert.deepEqual(duplicate, saved);
  assert.deepEqual(counts, before);
  assert.deepEqual([counts.whisper, counts.writer], [2, 2]);
  restart();
  assert.deepEqual((await app.call("tutorial-draft-list")).drafts, []);
  assert.equal((await app.call("tutorial-session-status")).captureWarningId, first.id);
  assert.equal(db.db.prepare("SELECT count(*) n FROM notes WHERE note_type='tutorial'").get().n, 2);
  assert.deepEqual(added, [first.result.noteId, saved.noteId]);
  const { unified } = await import("unified");
  const { default: remarkParse } = await import("remark-parse");
  for (const [i, { id, noteId }] of [
    { id: first.id, noteId: first.result.noteId },
    { id: second.id, noteId: saved.noteId },
  ].entries()) {
    const note = db.getNote(noteId);
    assert.equal(note.title, "Tutorial");
    assert.equal(note.transcript, narration[i] + " " + spokenWithoutShot);
    assert.equal((await app.call("tutorial-reveal-export", { noteId })).success, true);
    assert.equal(path.basename(revealed), id);
    const copy = path.join(profile, "copies", id);
    fs.cpSync(revealed, copy, {
      recursive: true,
      filter: (p) => path.basename(p) !== ".samma-export.json",
    });
    const markdown = fs.readFileSync(path.join(copy, "Tutorial.md"), "utf8");
    assert.ok(markdown.includes(spokenWithoutShot));
    assert.ok(markdown.includes(narration[i]));
    const images = [];
    function visit(n) {
      if (n.type === "image") images.push(n.url);
      n.children?.forEach(visit);
    }
    visit(unified().use(remarkParse).parse(markdown));
    assert.deepEqual(images, [`tutorial-${id}-assets/shot-0001.png`]);
    assert.deepEqual(fs.readFileSync(path.join(copy, images[0])), shots[i]);
    const entries = db.getMirrorFiles(fs.realpathSync(mirrorDir), noteId);
    const md = entries.find((entry) => entry.kind === "note");
    const asset = entries.find((entry) => entry.kind === "tutorial_asset");
    assert.equal(asset.relPath, path.join(path.dirname(md.relPath), images[0]));
    assert.deepEqual(fs.readFileSync(path.join(mirrorDir, asset.relPath)), shots[i]);
    const read = await app.call("tutorial-read-image", { noteId, fileName: images[0] });
    assert.deepEqual(Buffer.from(read.bytes), shots[i]);
    assert.equal(fs.existsSync(path.join(profile, "tutorial-sessions", id)), false);
  }
  const mirroredAssets = db
    .getMirrorFiles(fs.realpathSync(mirrorDir))
    .filter((e) => e.kind === "tutorial_asset");
  assert.equal(mirroredAssets.length, 2);
  db.setActiveAccountId("another");
  const dismiss = () => app.call("tutorial-dismiss-capture-warning", { draftId: first.id });
  assert.equal((await app.call("tutorial-session-status")).captureWarningId, undefined);
  assert.equal((await dismiss()).code, "not_found");
  await app.sync.enable(mirrorDir);
  for (const entry of mirroredAssets) assert.ok(fs.existsSync(path.join(mirrorDir, entry.relPath)));
  app.sync.disable();
  db.setActiveAccountId("owner");
  assert.equal((await dismiss()).success, true);
  restart();
  assert.equal((await app.call("tutorial-session-status")).captureWarningId, undefined);
});

const { linkNote } = require("./harness/legacyRows");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID, createHash } = require("node:crypto");
const { createDb } = require("./harness/db");
const { getUserDataDir } = require("./harness/electronStub");
const DatabaseManager = require("../../src/helpers/database");
const { TutorialDrafts } = require("../../src/helpers/tutorialDrafts");
const { TutorialPublication } = require("../../src/helpers/tutorialPublication");
const { createNoteFilesSync } = require("../../src/helpers/noteFilesSync");
const { imageRefs } = require("../../src/helpers/tutorialPackages");

const turns = () => new Promise((done) => setImmediate(done));
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const black = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC",
  "base64"
);
const white = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC",
  "base64"
);

function fixture(t, owner = "A") {
  const initial = createDb(t);
  if (!initial) return;
  const userData = getUserDataDir();
  const h = { db: initial, userData, added: [], checked: [], generationCalls: 0 };
  h.open = (db, owner) => {
    h.db = db;
    db.setActiveAccountId(owner);
    let service;
    const drafts = new TutorialDrafts({
      root: path.join(userData, "tutorial-sessions"),
      getOwner: () => (service?.unavailable(db.activeAccountId) ? undefined : db.activeAccountId),
      lookupPublication: (id, o) => db.lookupTutorialPublication(id, o),
      claimedOwner: (id) => db.tutorialBinding(id)?.owner_account_id,
      restoreLegacyCaptureWarning: (id, owner) => db.restoreLegacyTutorialCaptureWarning(id, owner),
      settled: () => service.reconcile(),
      hasVerifiedPackage: (m, o) => service.hasVerifiedPackage(m, o),
      publish: (ctx) => service.publish(ctx),
      resolveExport: (id, o) => service.resolveExport(id, o),
      readImage: (request) => service.readImage(request),
      discardUnpublished: (...args) => service.discardUnpublished(...args),
      showDirectory: (p) => {
        h.revealed = p;
        return "";
      },
      generate: () => {
        h.generationCalls++;
        throw Error("Unexpected inference");
      },
    });
    h.mirror = {
      publishTutorialChecked: async (id, guard) => {
        guard();
        h.checked.push(id);
      },
    };
    service = new TutorialPublication({
      database: db,
      drafts,
      mirror: () => h.mirror,
      noteAdded: (n) => h.added.push(n.id),
    });
    Object.assign(h, { service, drafts });
    service.start();
    drafts.recover();
  };
  h.open(initial, owner);
  h.restart = (o = h.db.activeAccountId) => {
    h.db.db.close();
    const fresh = new DatabaseManager();
    h.open(fresh, o);
    t.after(() => {
      if (fresh.db.open) fresh.db.close();
    });
  };
  h.prepare = (shots = [black], title = "Tutorial") => {
    const id = randomUUID(),
      owner = h.db.activeAccountId;
    const storage = h.drafts.storage;
    const dir = storage.create(id, owner);
    fs.writeFileSync(path.join(dir, "narration.wav"), Buffer.alloc(76), { mode: 0o600 });
    const files = shots.map((bytes, i) => {
      const name = `shot-${String(i + 1).padStart(4, "0")}.png`;
      fs.writeFileSync(path.join(dir, name), bytes, { mode: 0o600 });
      return name;
    });
    const manifest = {
      version: 1,
      id,
      ownerAccountId: owner,
      title,
      startedAtMs: 0,
      stoppedAtMs: 2750,
      durationMs: 2750,
      audioFile: "narration.wav",
      audioBytes: 76,
      events: files.map((file, i) => ({
        seq: i + 1,
        tMs: i,
        file,
        source: "manual",
        nearUniform: false,
      })),
      settings: { whisperModel: "base", writerModel: null, language: null },
      phase: "exporting",
      failure: null,
      noteId: null,
      resultKind: null,
    };
    storage.putManifest(manifest);
    const refs = files.map((file) => `tutorial-${id}-assets/${file}`);
    const content = ["Synthetic narration", ...refs.map((ref) => `![step](${ref})`)].join("\n\n");
    storage.putArtifact(manifest, "transcript.json", {
      text: "Synthetic narration",
      segments: [],
      basicMarkdown: content,
    });
    storage.putArtifact(manifest, "output.json", {
      markdown: content,
      resultKind: "basic",
      images: files,
      transcriptText: "Synthetic narration",
    });
    return {
      id,
      dir,
      package: path.join(userData, "tutorial-exports", id),
      refs,
      files,
      content,
      shots,
    };
  };
  h.run = ({ id }) => h.drafts.run({ draftId: id, mode: "retry" });
  h.scope = (owner) => {
    h.db.setActiveAccountId(owner);
    h.drafts.scopeChanged();
  };
  h.count = () => h.db.db.prepare("SELECT count(*) AS n FROM notes").get().n;
  return h;
}

test("two default titles produce independent portable packages, scoped files, and normal first-insert events", async (t) => {
  const h = fixture(t);
  if (!h) return;
  const a = h.prepare([black, white]),
    b = h.prepare([white]),
    c = h.prepare([]);
  h.db.bindDefaultPrivateSpace("new-home");
  h.db.setActiveWorkspaceScope({
    activeWorkspaceId: "workspace-b",
    defaultWorkspaceId: "new-home",
  });
  for (const draft of [a, b, c]) {
    const result = await h.run(draft);
    assert.equal(result.success, true);
    const note = h.db.getNote(result.noteId);
    assert.equal(note.client_note_id, draft.id);
    assert.equal(note.space_id, h.db.getPrivateSpaceId("workspace-b"));
    assert.equal(note.audio_duration_seconds, 2.75);
    assert.equal(note.transcript, "Synthetic narration");
    assert.equal(note.content, draft.content);
    const copy = path.join(h.userData, "copy-" + draft.id);
    fs.cpSync(draft.package, copy, { recursive: true });
    const receipt = JSON.parse(fs.readFileSync(path.join(copy, ".samma-export.json")));
    fs.unlinkSync(path.join(copy, ".samma-export.json"));
    assert.equal(receipt.markdownSha256, hash(draft.content));
    assert.deepEqual(
      imageRefs(fs.readFileSync(path.join(copy, "Tutorial.md"), "utf8")),
      draft.refs
    );
    assert.deepEqual(
      receipt.images.map((r) => r.sha256),
      draft.shots.map(hash)
    );
    for (const [i, ref] of draft.refs.entries()) {
      assert.deepEqual(fs.readFileSync(path.join(copy, ref)), draft.shots[i]);
      assert.equal(fs.statSync(path.join(draft.package, ref)).mode & 0o077, 0);
    }
    assert.equal(fs.existsSync(draft.dir), false);
  }
  assert.equal(h.count(), 3);
  assert.deepEqual(h.checked, h.added);
  h.restart();
  assert.deepEqual(h.drafts.list().drafts, []);
  const noteId = h.added[0];
  assert.equal(h.drafts.canReveal({ noteId }).canReveal, true);
  assert.equal((await h.drafts.reveal({ noteId })).success, true);
  assert.equal(h.revealed, a.package);
  const read = (fileName) => h.drafts.readImage({ noteId, fileName });
  assert.deepEqual(read(a.refs[0]).bytes, black);
  assert.equal(read(b.refs[0]).code, "not_found");
  assert.equal(read("../" + a.refs[0]).code, "invalid_request");
  const remote = h.db.saveNote("Tutorial", a.content, "tutorial").note;
  assert.deepEqual(h.service.getTutorialAssets(remote), []);
  assert.equal(h.drafts.canReveal({ noteId: remote.id }).canReveal, false);
  h.scope("B");
  assert.equal(read(a.refs[0]).code, "not_found");
  assert.equal(h.drafts.canReveal({ noteId }).canReveal, false);
  h.scope(null);
  assert.equal(read(a.refs[0]).code, "not_found");
});

test("partial staging, renamed package, aborted SQLite transaction, mirror and completion boundaries survive restart", async (t) => {
  const h = fixture(t);
  if (!h) return;
  const a = h.prepare([black, white]);
  const write = fs.writeFileSync;
  const fail = t.mock.method(fs, "writeFileSync", function (file, data, ...args) {
    if (Buffer.isBuffer(data) && data.equals(white)) throw Error("disk full");
    return write.call(this, file, data, ...args);
  });
  assert.equal((await h.run(a)).code, "export_failed");
  fail.mock.restore();
  assert.equal(h.count(), 0);
  assert.equal(fs.existsSync(a.package), false);
  const stage = path.join(path.dirname(a.package), ".staging-" + a.id);
  fs.mkdirSync(stage);
  fs.writeFileSync(path.join(stage, "partial"), "interrupted");
  h.restart();
  h.db.db.exec(
    "CREATE TEMP TRIGGER simulate_abort BEFORE INSERT ON tutorial_publications BEGIN SELECT RAISE(ABORT, 'disk full'); END"
  );
  assert.equal((await h.run(a)).code, "note_save_failed");
  assert.equal(h.count(), 0);
  assert.equal(fs.existsSync(a.package), true);
  assert.equal(fs.existsSync(stage), false);
  fs.unlinkSync(path.join(a.dir, a.files[0]));
  fs.unlinkSync(path.join(a.dir, "transcript.json"));
  h.restart();
  h.mirror.publishTutorialChecked = () => {
    throw Error("read-only mirror");
  };
  assert.equal((await h.run(a)).code, "export_failed");
  const noteId = h.added[0];
  assert.equal(h.drafts.canReveal({ noteId }).canReveal, false);
  h.restart();
  assert.equal(h.drafts.list().drafts[0].noteId, noteId);
  const edited = "A new introduction.\n" + a.content + "\nAn edit between attempts.";
  h.db.updateNote(noteId, { content: edited });
  h.db.db.prepare("UPDATE notes SET client_note_id=? WHERE id=?").run(randomUUID(), noteId);
  const storage = h.drafts.storage,
    oldPut = storage.putManifest.bind(storage);
  t.mock.method(storage, "putManifest", (m) => {
    if (m.phase === "completed") throw Error("interrupted");
    oldPut(m);
  });
  assert.equal((await h.run(a)).success, false);
  assert.deepEqual(h.checked, [noteId]);
  h.restart();
  const failure = t.mock.method(h.drafts.storage, "retire", () => {
    throw Error("denied");
  });
  assert.equal((await h.run(a)).success, true);
  assert.equal(h.drafts.storage.manifest(a.id).phase, "completed");
  assert.deepEqual(h.drafts.list().drafts, []);
  failure.mock.restore();
  h.restart();
  assert.equal(fs.existsSync(a.dir), false);
  assert.equal(h.count(), 1);
  assert.deepEqual(h.added, [noteId]);
  assert.equal(h.generationCalls, 0);
  assert.equal(h.db.getNote(noteId).content, edited);
  assert.equal(fs.readFileSync(path.join(a.package, "Tutorial.md"), "utf8"), a.content);
  assert.deepEqual(
    h.service.getTutorialAssets(h.db.getNote(noteId)).map((i) => i.bytes),
    a.shots
  );
});

test("tombstone, restore, permanent deletion and discard never resurrect the note", async (t) => {
  const h = fixture(t);
  if (!h) return;
  const a = h.prepare(),
    b = h.prepare([white]);
  assert.equal((await h.run(b)).success, true);
  h.mirror.publishTutorialChecked = () => {
    throw Error("collision");
  };
  assert.equal((await h.run(a)).code, "export_failed");
  const noteId = h.added[1];
  linkNote(h.db, noteId, "cloud-a");
  h.db.deleteNote(noteId);
  h.restart();
  assert.equal((await h.run(a)).code, "note_deleted");
  assert.equal(fs.existsSync(a.package), true);
  h.db.db.prepare("UPDATE notes SET deleted_at=NULL, cloud_id=NULL WHERE id=?").run(noteId);
  assert.equal(h.drafts.list().drafts[0].noteId, noteId);
  h.db.deleteNote(noteId);
  await turns();
  assert.equal(fs.existsSync(a.package), false);
  h.restart();
  assert.equal(h.db.lookupTutorialPublication(a.id, "A").state, "removed");
  assert.equal((await h.run(a)).code, "note_deleted");
  assert.equal((await h.drafts.discard({ draftId: a.id })).success, true);
  assert.equal((await h.drafts.discard({ draftId: a.id })).success, true);
  assert.equal(h.db.tutorialBinding(a.id), undefined);
  assert.equal(fs.existsSync(b.package), true);
  h.db.deleteNote(h.added[0]);
  await turns();
  assert.equal(fs.existsSync(b.package), false);
  assert.equal(h.count(), 0);
});

test("unpublished discard verifies ownership; discard after insert preserves the note and snapshot", async (t) => {
  const h = fixture(t);
  if (!h) return;
  const a = h.prepare(),
    b = h.prepare();
  const fail = t.mock.method(h.db, "commitTutorialNote", () => {
    throw Error("read-only DB");
  });
  assert.equal((await h.run(a)).code, "note_save_failed");
  fail.mock.restore();
  h.mirror.publishTutorialChecked = () => {
    throw Error("unwritable mirror");
  };
  assert.equal((await h.run(b)).code, "export_failed");
  h.restart();
  assert.equal((await h.drafts.discard({ draftId: a.id })).success, true);
  assert.equal(fs.existsSync(a.package), false);
  assert.equal((await h.drafts.discard({ draftId: b.id })).success, true);
  assert.equal(fs.existsSync(b.package), true);
  assert.equal(h.count(), 1);
  assert.equal(h.drafts.canReveal({ noteId: h.added[0] }).canReveal, true);
});

test("same-package content conflicts, bad hashes, and linked private paths fail closed", async (t) => {
  const h = fixture(t);
  if (!h) return;
  const a = h.prepare();
  const exportsRoot = path.dirname(a.package);
  const outside = path.join(h.userData, "outside");
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, exportsRoot);
  assert.equal((await h.run(a)).success, false);
  assert.deepEqual(fs.readdirSync(outside), []);
  fs.unlinkSync(exportsRoot);
  fs.mkdirSync(exportsRoot);
  fs.mkdirSync(a.package);
  fs.writeFileSync(path.join(a.package, "Tutorial.md"), "user's copy");
  assert.equal((await h.run(a)).success, false);
  assert.equal(fs.readFileSync(path.join(a.package, "Tutorial.md"), "utf8"), "user's copy");
  fs.renameSync(a.package, path.join(outside, "user"));
  const { noteId } = await h.run(a);
  assert.ok(noteId);
  const file = path.join(a.package, a.refs[0]);
  fs.writeFileSync(file, white);
  assert.equal(h.drafts.readImage({ noteId, fileName: a.refs[0] }).success, false);
  assert.throws(() => h.service.getTutorialAssets(h.db.getNote(noteId)));
  const ext = path.join(outside, "outside.png");
  fs.writeFileSync(ext, black);
  fs.unlinkSync(file);
  fs.symlinkSync(ext, file);
  assert.equal(h.drafts.readImage({ noteId, fileName: a.refs[0] }).success, false);
  assert.equal((await h.drafts.reveal({ noteId })).success, false);
});

test("an upgraded export retry recovers an owner's legacy warning without reviving a dismissal", async (t) => {
  const h = fixture(t);
  if (!h) return;
  const draft = h.prepare();
  const manifest = h.drafts.storage.manifest(draft.id);
  h.drafts.storage.putManifest({ ...manifest, screenshotsIncomplete: true });
  h.mirror.publishTutorialChecked = () => {
    throw Error("mirror unavailable");
  };
  assert.equal((await h.run(draft)).code, "export_failed");
  // Reopen the three-column binding schema with the note already committed.
  h.db.db.exec(
    "DROP INDEX idx_tutorial_capture_warning; ALTER TABLE tutorial_publications DROP COLUMN capture_warning"
  );
  h.restart("B");
  assert.equal(h.db.pendingTutorialCaptureWarning("B"), null);
  assert.equal((await h.run(draft)).code, "not_found");
  h.scope("A");
  assert.equal((await h.run(draft)).success, true);
  assert.equal(h.db.pendingTutorialCaptureWarning("A"), draft.id);
  assert.equal(h.count(), 1);
  assert.equal(fs.existsSync(draft.dir), false);
  assert.equal(h.db.dismissTutorialCaptureWarning(draft.id, "A"), true);

  const dismissed = h.prepare();
  h.drafts.storage.putManifest({
    ...h.drafts.storage.manifest(dismissed.id),
    screenshotsIncomplete: true,
  });
  h.mirror.publishTutorialChecked = () => {
    throw Error("mirror unavailable");
  };
  assert.equal((await h.run(dismissed)).code, "export_failed");
  assert.equal(h.db.dismissTutorialCaptureWarning(dismissed.id, "A"), true);
  h.restart();
  assert.equal((await h.run(dismissed)).success, true);
  assert.equal(h.db.pendingTutorialCaptureWarning("A"), null);
  assert.equal(h.count(), 2);
});

test("guest claim transfers only published recordings, and a team move and private fork keep the same numeric binding", async (t) => {
  const h = fixture(t, null);
  if (!h) return;
  const a = h.prepare(),
    unfinished = h.prepare([]);
  const { noteId } = await h.run(a);
  h.scope("A");
  h.db.claimSignedOutPrivateNotes();
  assert.deepEqual(h.db.tutorialBinding(a.id), {
    draft_id: a.id,
    note_id: noteId,
    owner_account_id: "A",
  });
  assert.equal(h.drafts.list().drafts.length, 0);
  assert.deepEqual(h.service.readImage({ noteId, fileName: a.refs[0] }).bytes, black);
  h.scope(null);
  assert.deepEqual(
    h.drafts.list().drafts.map((r) => r.id),
    [unfinished.id]
  );
  assert.equal(h.service.readImage({ noteId, fileName: a.refs[0] }).success, false);
  h.scope("A");
  h.db.bindDefaultPrivateSpace("w");
  const team = h.db.db
    .prepare(
      "INSERT INTO spaces(client_space_id,kind,name,workspace_id) VALUES (?, 'team','Team','w')"
    )
    .run(randomUUID()).lastInsertRowid;
  h.db.db.prepare("INSERT INTO space_accounts(space_id,account_id) VALUES (?,?)").run(team, "A");
  h.db.db.prepare("INSERT INTO space_accounts(space_id,account_id) VALUES (?,?)").run(team, "B");
  assert.equal(h.db.updateNote(noteId, { space_id: team, folder_id: null }).success, true);
  h.scope("B");
  assert.ok(h.db.getNote(noteId));
  assert.throws(() => h.service.getTutorialAssets(h.db.getNote(noteId)), { code: "export_failed" });
  assert.equal(h.service.readImage({ noteId, fileName: a.refs[0] }).code, "not_found");
  h.scope("A");
  h.db.db.prepare("DELETE FROM space_accounts WHERE space_id=? AND account_id='B'").run(team);
  const result = h.db.purgeSpace(team);
  assert.equal(result.success, true);
  const fork = h.db.getNote(noteId);
  assert.notEqual(fork.client_note_id, a.id);
  assert.equal(fork.space_id, h.db.getPrivateSpaceId());
  h.restart();
  assert.deepEqual(h.service.readImage({ noteId, fileName: a.refs[0] }).bytes, black);
  assert.equal(h.db.tutorialBinding(a.id).note_id, noteId);
});

test("a shared-space reconcile preserves another owner's local PNGs and mirrors an unbound tutorial as text", async (t) => {
  const h = fixture(t);
  if (!h) return;
  const a = h.prepare();
  const { noteId } = await h.run(a);
  h.db.bindDefaultPrivateSpace("w");
  const teamId = h.db.db
    .prepare(
      "INSERT INTO spaces(client_space_id,kind,name,workspace_id) VALUES (?, 'team','Team','w')"
    )
    .run(randomUUID()).lastInsertRowid;
  const grant = h.db.db.prepare("INSERT INTO space_accounts(space_id,account_id) VALUES (?,?)");
  for (const owner of ["A", "B"]) grant.run(teamId, owner);
  assert.equal(h.db.updateNote(noteId, { space_id: teamId, folder_id: null }).success, true);
  const mirror = createNoteFilesSync({
    getDatabase: () => h.db,
    getSpeakerMappings: () => ({}),
    getTutorialAssets: (note) => h.service.getTutorialAssets(note),
  });
  const base = path.join(h.userData, "mirror");
  t.after(() => mirror.disable());
  await mirror.enable(base);
  const ledger = () => h.db.getMirrorFiles(fs.realpathSync(base), noteId);
  const before = ledger();
  const png = path.join(base, before.find((row) => row.kind === "tutorial_asset").relPath);
  h.scope("B");
  assert.ok(h.db.getNote(noteId));
  const remote = h.db.saveNote("Text-only tutorial", a.content, "tutorial").note;
  await mirror.rebuild();
  assert.deepEqual(ledger(), before);
  assert.deepEqual(fs.readFileSync(png), black);
  assert.deepEqual(h.service.readImage({ noteId, fileName: a.refs[0] }), {
    success: false,
    code: "not_found",
  });
  assert.ok(fs.readFileSync(mirror.notePath(remote.id), "utf8").includes(a.content));
  assert.deepEqual(
    h.db.getMirrorFiles(fs.realpathSync(base), remote.id).map((row) => row.kind),
    ["note"]
  );
  assert.equal(h.drafts.canReveal({ noteId: remote.id }).canReveal, false);
});

test("startup merge transfers equivalent bindings, keeps detached edits and resolves multiple inventories in Markdown order", async (t) => {
  const h = fixture(t);
  if (!h) return;
  const a = h.prepare([black]),
    b = h.prepare([white]),
    c = h.prepare([black]);
  const { noteId: first } = await h.run(a),
    { noteId: second } = await h.run(b),
    { noteId: distinct } = await h.run(c);
  h.db.db.exec("UPDATE notes SET cloud_id='one', sync_status='synced', cloud_revision=1");
  h.db.db
    .prepare("UPDATE notes SET content=?, cloud_revision=2 WHERE id=?")
    .run(b.content + "\n" + a.content, first);
  h.db.db
    .prepare("UPDATE notes SET sync_status='pending', content='Distinct local edit' WHERE id=?")
    .run(distinct);
  h.restart();
  assert.equal(h.db.getNote(second), null);
  assert.equal(h.db.tutorialBinding(b.id).note_id, first);
  assert.equal(h.db.tutorialBinding(c.id).note_id, distinct);
  assert.equal(h.db.getNote(distinct).cloud_id, null);
  const note = h.db.getNote(first);
  assert.deepEqual(
    h.service.getTutorialAssets(note).map((i) => i.bytes),
    [white, black]
  );
  assert.equal(h.service.resolveExport(first, "A"), b.id);
  assert.equal(h.service.readImage({ noteId: first, fileName: c.refs[0] }).success, false);
  h.db.updateNote(first, { content: "Edited without images" });
  assert.equal(h.service.resolveExport(first, "A"), [a.id, b.id].sort()[0]);
});

test("insertion reconciles only a scoped live tutorial, preserves edits and rolls back on incompatible or tombstoned keys", async (t) => {
  const h = fixture(t);
  if (!h) return;
  const a = h.prepare(),
    b = h.prepare(),
    c = h.prepare(),
    d = h.prepare();
  const seed = (draft, type, scope) => {
    h.scope(scope);
    const note = h.db.saveNote("User title", "preserved", type).note;
    h.db.db.prepare("UPDATE notes SET client_note_id=? WHERE id=?").run(draft.id, note.id);
    return note.id;
  };
  const existing = seed(a, "tutorial", "A");
  const otherType = seed(b, "personal", "A");
  const tomb = seed(c, "tutorial", "A");
  linkNote(h.db, tomb, "deleted");
  h.db.deleteNote(tomb);
  const foreign = seed(d, "tutorial", "B");
  h.scope("A");
  assert.equal((await h.run(a)).noteId, existing);
  assert.equal(h.db.getNote(existing).content, "preserved");
  assert.equal((await h.run(b)).code, "note_save_failed");
  assert.equal((await h.run(c)).code, "note_deleted");
  assert.equal((await h.run(d)).code, "note_save_failed");
  assert.equal(h.db.getNote(otherType).note_type, "personal");
  h.scope("B");
  assert.equal(h.db.getNote(foreign).content, "preserved");
  assert.deepEqual(h.added, []);
  assert.equal(h.count(), 4);
});

test("account erasure drains late publication and reopens a durable erase journal with other scopes intact", async (t) => {
  const h = fixture(t, null);
  if (!h) return;
  const guest = h.prepare();
  h.scope("B");
  const b = h.prepare([white]);
  await h.run(b);
  const other = h.prepare();
  h.scope("A");
  const a = h.prepare(),
    recording = h.prepare();
  const unsealed = randomUUID();
  h.drafts.storage.create(unsealed, "A");
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  let lateWrites = 0;
  h.mirror.publishTutorialChecked = async (_id, guard) => {
    entered.resolve();
    await release.promise;
    guard();
    lateWrites++;
  };
  const publication = h.run(a);
  await entered.promise;
  const erase = h.drafts.withOperationsPaused("A", async () => {
    h.service.commitAccountErase("A", () => h.db.deleteAccountData("A"));
    // Simulate process exit after the SQLite commit but before filesystem deletion.
  });
  assert.equal((await h.run(recording)).code, "busy");
  release.resolve();
  assert.equal((await publication).code, "not_found");
  await erase;
  assert.equal(lateWrites, 0);
  const remove = t.mock.method(h.service.packages, "remove", () => {
    throw Error("unwritable");
  });
  assert.throws(() => h.service.finishErase("A"), /unwritable/);
  remove.mock.restore();
  assert.equal(h.drafts.list().success, false);
  h.restart("B");
  assert.equal(fs.existsSync(a.package), false);
  for (const draft of [a, recording]) assert.equal(fs.existsSync(draft.dir), false);
  assert.equal(fs.existsSync(path.join(h.drafts.storage.root, unsealed)), false);
  assert.equal(h.db.tutorialBinding(a.id), undefined);
  assert.equal(h.db.db.prepare("SELECT count(*) AS n FROM tutorial_pending_erases").get().n, 0);
  assert.equal(fs.existsSync(b.package), true);
  assert.deepEqual(
    h.drafts.list().drafts.map((x) => x.id),
    [other.id]
  );
  h.scope(null);
  assert.deepEqual(
    h.drafts.list().drafts.map((x) => x.id),
    [guest.id]
  );
});

test("pending full reset drains all owners, removes incomplete and legacy data and leaves external copies", async (t) => {
  const h = fixture(t, null);
  if (!h) return;
  const guest = h.prepare();
  await h.run(guest);
  h.scope("B");
  h.prepare([]);
  h.scope("A");
  const a = h.prepare();
  const external = path.join(h.userData, "external-user-copy");
  fs.cpSync(guest.package, external, { recursive: true });
  const legacy = path.join(h.drafts.storage.root, "legacy");
  fs.mkdirSync(legacy);
  fs.writeFileSync(path.join(legacy, "narration.wav"), "legacy audio");
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  h.mirror.publishTutorialChecked = async (_id, guard) => {
    entered.resolve();
    await release.promise;
    guard();
  };
  const job = h.run(a);
  await entered.promise;
  h.service.markReset();
  const reset = h.drafts.withOperationsPaused(undefined, () => {});
  release.resolve();
  assert.equal((await job).success, false);
  await reset;
  h.restart();
  assert.equal(fs.existsSync(h.service.packages.root), false);
  assert.equal(fs.existsSync(h.drafts.storage.root), false);
  assert.deepEqual(fs.readFileSync(path.join(external, guest.refs[0])), black);
  assert.equal(h.db.db.prepare("SELECT count(*) AS n FROM tutorial_publications").get().n, 0);
  assert.deepEqual(h.drafts.list().drafts, []);
});

test("conflicting original bytes block package adoption; deletion leaves user additions and edits", async (t) => {
  const h = fixture(t);
  if (!h) return;
  const a = h.prepare([black, white]);
  const fault = t.mock.method(h.db, "commitTutorialNote", () => {
    throw Error("DB unavailable");
  });
  assert.equal((await h.run(a)).code, "note_save_failed");
  fault.mock.restore();
  fs.writeFileSync(path.join(a.dir, a.files[0]), white);
  h.restart();
  assert.equal((await h.run(a)).code, "export_failed");
  assert.equal(h.count(), 0);
  fs.writeFileSync(path.join(a.dir, a.files[0]), black);
  const { noteId } = await h.run(a);
  assert.ok(noteId);
  const extra = path.join(a.package, "user.txt"),
    edited = path.join(a.package, a.refs[1]);
  fs.writeFileSync(extra, "user's addition");
  fs.writeFileSync(edited, black);
  h.db.deleteNote(noteId);
  await turns();
  assert.equal(fs.existsSync(path.join(a.package, a.refs[0])), false);
  assert.equal(fs.existsSync(path.join(a.package, "Tutorial.md")), false);
  assert.deepEqual(fs.readFileSync(edited), black);
  assert.equal(fs.readFileSync(extra, "utf8"), "user's addition");
  assert.equal(h.db.tutorialBinding(a.id), undefined);
});

test("scope change during private staging drains the obsolete attempt before insertion or reveal", async (t) => {
  const h = fixture(t);
  if (!h) return;
  const a = h.prepare([black, white]);
  const run = h.run(a);
  setImmediate(() => h.scope("B"));
  assert.equal((await run).code, "not_found");
  assert.equal(h.count(), 0);
  assert.equal(fs.existsSync(a.package), false);
  assert.deepEqual(h.drafts.list().drafts, []);
  h.restart("A");
  assert.equal((await h.run(a)).success, true);
});

test("rotation during package staging and checked mirroring waits for the bound owner at each destination", async (t) => {
  const h = fixture(t);
  if (!h) return;
  const a = h.prepare([black, white]);
  let rotating = false;
  t.mock.method(h.drafts, "getOwner", () => (rotating ? undefined : "A"));
  t.mock.method(h.drafts, "isRotating", (owner) => rotating && owner === "A");
  const sync = createNoteFilesSync({
    getDatabase: () => h.db,
    getSpeakerMappings: () => ({}),
    getTutorialAssets: (note) => h.service.getTutorialAssets(note),
  });
  const base = path.join(h.userData, "mirror");
  t.after(() => sync.disable());
  await sync.enable(base);
  const inMirror = Promise.withResolvers();
  h.mirror.publishTutorialChecked = (...args) => {
    rotating = true;
    inMirror.resolve();
    return sync.publishTutorialChecked(...args);
  };
  const run = h.run(a);
  await turns();
  rotating = true;
  await turns();
  assert.equal(h.count(), 0);
  assert.equal(fs.existsSync(a.package), false);
  rotating = false;
  h.drafts.scopeChanged();
  await inMirror.promise;
  const [id] = h.added;
  assert.equal(h.count(), 1);
  assert.deepEqual(h.db.getMirrorFiles(fs.realpathSync(base), id), []);
  rotating = false;
  h.drafts.scopeChanged();
  assert.deepEqual(await run, { success: true, noteId: id, resultKind: "basic" });
  const dir = path.dirname(sync.notePath(id));
  for (const [i, ref] of a.refs.entries())
    assert.deepEqual(fs.readFileSync(path.join(dir, ref)), a.shots[i]);
});

test("deletion cleanup never treats an incomplete database or another transaction's rollback as a missing note", async (t) => {
  const h = fixture(t);
  if (!h) return;
  const a = h.prepare();
  const { noteId } = await h.run(a);
  assert.throws(() =>
    h.db.db.transaction(() => {
      h.db.db.prepare("DELETE FROM notes WHERE id=?").run(noteId);
      throw Error("rolled back");
    })()
  );
  await turns();
  assert.equal(fs.existsSync(a.package), true);
  assert.equal(h.db.tutorialBinding(a.id).note_id, noteId);
  h.db.tutorialDatabaseReady = false;
  h.db.deleteNote(noteId);
  await turns();
  h.service.reconcile();
  assert.ok(fs.existsSync(a.package));
  h.restart();
  assert.equal(fs.existsSync(a.package), false);
  assert.equal(h.db.tutorialBinding(a.id), undefined);
});

test("a corrupt image reference is regenerated from the transcript before publication", async (t) => {
  const h = fixture(t);
  if (!h) return;
  const a = h.prepare();
  const checkpoint = path.join(a.dir, "output.json");
  const output = JSON.parse(fs.readFileSync(checkpoint));
  fs.writeFileSync(
    checkpoint,
    JSON.stringify({ ...output, markdown: "![alien](https://invalid.example/image.png)" })
  );
  h.restart();
  let regenerated = 0;
  h.drafts.generate = (ctx) => {
    assert.equal(ctx.transcript.text, "Synthetic narration");
    assert.equal(ctx.output, null);
    regenerated++;
    ctx.checkpointOutput({ markdown: a.content, resultKind: "basic", images: a.files });
  };
  assert.equal((await h.run(a)).success, true);
  assert.equal(regenerated, 1);
  assert.equal(fs.readFileSync(path.join(a.package, "Tutorial.md"), "utf8"), a.content);
});

function syncFixture(t, h, include = []) {
  const { createSyncEngine } = require("../../src/helpers/sync/engine");
  const { createSyncService } = require("../../src/helpers/sync/service");
  const { createSyncSchema } = require("../../src/helpers/sync/localSchema");
  const { ATTACHMENTS_SCHEMA_VERSION } = require("../../src/helpers/sync/attachments");
  const database = h.db;
  const db = database.db;
  const binding = {
    device_id: randomUUID(),
    library_id: randomUUID(),
    instance_id: randomUUID(),
    epoch: 1,
    backend: { migrationVersion: ATTACHMENTS_SCHEMA_VERSION },
  };
  createSyncSchema(database);
  const transport = {};
  const engine = createSyncEngine({ db: database, transport, binding });
  engine.importLocal({ notes: include });
  db.exec("DELETE FROM sync_dirty");
  const calls = [],
    manifests = [],
    reads = [];
  const cacheDir = path.join(h.userData, "sync-attachments");
  const status = { pendingUpload: [], missing: [], quota: null };
  const attachments = {
    recordNoteAttachments(sql, { noteId, attachments }) {
      assert.equal(sql, db);
      manifests.push({ noteId, attachments });
      calls.push("manifest");
    },
    readAttachment(options) {
      reads.push(options);
      return black;
    },
    attachmentStatus: () => status,
    uploadPending(options) {
      options.checkBinding();
      calls.push("upload");
      return { status: status.quota?.code || "ok" };
    },
    downloadPending(options) {
      assert.equal(options.cacheDir, cacheDir);
      assert.ok(options.maxBytes > 0 && options.maxBytes <= 50 * 1024 * 1024);
      calls.push("download");
      return { status: "ok" };
    },
    collectGarbage() {
      calls.push("gc");
      return { status: "ok" };
    },
  };
  const service = createSyncService({
    database,
    cacheDir,
    attachments,
    notify() {},
    getTutorialAssets: (note) => h.service.getTutorialAssets(note),
    makeTransport: () => transport,
    makeEngine: ({ onRemoteApply }) => ({
      status: () => engine.status(),
      syncUntilQuiet() {
        calls.push("sync");
        onRemoteApply("attachment", randomUUID());
        return { status: "quiet" };
      },
    }),
    secretCrypto: { encrypt: (s) => Buffer.from(s), decrypt: (b) => ({ value: b.toString() }) },
  });
  t.after(() => service.close());
  h.service.readAttachment = service.readTutorialAttachment;
  return { service, status, calls, reads, manifests, attachments, binding, transport, cacheDir };
}

test("a chats-only library syncs text without scheduling Storage transfers", async (t) => {
  const h = fixture(t);
  if (!h) return;
  const { noteId } = await h.run(h.prepare());
  const { service, calls, binding } = syncFixture(t, h, [noteId]);
  h.db.db
    .prepare("UPDATE sync_binding SET backend=?")
    .run(JSON.stringify({ migrationVersion: binding.backend.migrationVersion - 1 }));
  assert.equal((await service.syncNow()).attachmentStatus, null);
  assert.deepEqual(calls, ["sync"]);
});

test("sync backfills enrolled publications once, records verified edits and removes deleted images", async (t) => {
  const h = fixture(t);
  if (!h) return;
  const a = h.prepare([black, white]),
    skipped = h.prepare();
  const { noteId } = await h.run(a);
  await h.run(skipped);
  const { service, calls, manifests, status, binding } = syncFixture(t, h, [noteId]);
  await service.syncNow();
  assert.deepEqual(calls, ["manifest", "upload", "sync", "download", "gc"]);
  assert.deepEqual(manifests, [
    {
      noteId: a.id,
      attachments: a.refs.map((ref, i) => ({ ref, bytes: a.shots[i], mime: "image/png" })),
    },
  ]);
  calls.length = 0;
  await service.syncNow();
  assert.deepEqual(calls, ["upload", "sync", "download"]);
  const b = h.prepare();
  const published = await h.run(b);
  assert.equal(published.success, true);
  await service.syncNow();
  assert.equal(manifests.at(-1).noteId, b.id);
  h.db.updateNote(noteId, { content: `![first](${a.refs[1]})\n![again](${a.refs[1]})` });
  assert.equal(h.service.readImage({ noteId, fileName: a.refs[0] }).code, "not_found");
  await service.syncNow();
  assert.deepEqual(manifests.at(-1), {
    noteId: a.id,
    attachments: [{ ref: a.refs[1], bytes: white, mime: "image/png" }],
  });
  h.db.db.prepare("INSERT INTO sync_shadow(entity,item_id,seq) VALUES ('note',?,12)").run(a.id);
  h.db.db.prepare("DELETE FROM sync_dirty WHERE item_id=?").run(a.id);
  const row = { noteId: a.id, count: 1, originDevice: binding.device_id };
  status.pendingUpload = [row, { ...row, noteId: skipped.id }];
  status.missing = [
    { ...row, error: null },
    { ...row, error: "sensitive details" },
  ];
  status.quota = { code: "library_full" };
  calls.length = 0;
  const result = await service.syncNow();
  assert.deepEqual(calls, ["upload", "sync", "download"]);
  const safe = { ...row, title: "Tutorial", textSynced: true };
  assert.deepEqual(result.attachmentStatus, {
    pendingUpload: [safe],
    pendingManifest: [],
    missing: [safe],
    quota: status.quota,
  });
  h.db.deleteNote(noteId);
  await service.syncNow();
  assert.deepEqual(manifests.at(-1), { noteId: a.id, attachments: [] });
  assert.equal(
    manifests.some((m) => m.noteId === skipped.id),
    false
  );
});

test("only a current, referenced, bound tutorial can read an attachment without a package", async (t) => {
  const h = fixture(t);
  if (!h) return;
  const draft = h.prepare([black, white]);
  const note = h.db.saveNote("Remote", draft.content, "tutorial").note;
  const unbound = h.db.saveNote("Excluded", draft.content, "tutorial").note;
  const { service, reads, attachments, cacheDir, transport } = syncFixture(t, h, [note.id]);
  const read = (id = note.id, fileName = draft.refs[0]) =>
    h.drafts.readImage({ noteId: id, fileName });
  assert.equal((await read(unbound.id)).code, "not_found");
  assert.equal((await read(note.id, draft.refs[0].replace("0001", "0003"))).code, "not_found");
  assert.equal(reads.length, 0);
  assert.deepEqual((await read()).bytes, black);
  assert.equal(reads[0].noteId, h.db.getNote(note.id).client_note_id);
  assert.equal(reads[0].ref, draft.refs[0]);
  assert.equal(reads[0].transport, transport);
  assert.equal(reads[0].cacheDir, cacheDir);
  assert.equal(reads[0].epoch, 1);
  assert.equal(h.drafts.canReveal({ noteId: note.id }).canReveal, false);
  assert.equal((await h.drafts.reveal({ noteId: note.id })).code, "not_found");
  attachments.readAttachment = () => null;
  assert.equal((await read()).imageMissing, true);
  const pending = Promise.withResolvers();
  attachments.readAttachment = () => pending.promise;
  const inFlight = read();
  h.db.updateNote(note.id, { content: "Image removed" });
  pending.resolve(black);
  assert.equal((await inFlight).code, "not_found");
  h.db.updateNote(note.id, { content: draft.content });
  const changing = read();
  h.scope("B");
  assert.equal((await changing).code, "not_found");
  assert.equal((await read()).code, "not_found");
  assert.equal(service.status().attachmentStatus, null);
  assert.throws(reads[0].checkBinding, { code: "binding_changed" });
});

test("editing a pulled tutorial preserves retained image bytes and never publishes a partial set", async (t) => {
  const h = fixture(t);
  if (!h) return;
  const draft = h.prepare([black, white]);
  const note = h.db.saveNote("Remote", draft.content, "tutorial").note;
  const { attachments, manifests, service } = syncFixture(t, h, [note.id]);
  const noteId = h.db.getNote(note.id).client_note_id;
  for (const ref of draft.refs)
    h.db.db
      .prepare("INSERT INTO sync_shadow(entity,item_id,seq,fields) VALUES ('attachment',?,1,?)")
      .run(randomUUID(), JSON.stringify({ note: noteId, ref }));
  h.db.updateNote(note.id, { title: "Remote renamed" });
  await service.syncNow();
  assert.deepEqual(manifests, []);
  h.db.updateNote(note.id, { content: `![kept](${draft.refs[1]})` });
  attachments.readAttachment = () => null;
  await service.syncNow();
  assert.deepEqual(manifests, []);
  attachments.readAttachment = () => white;
  await service.syncNow();
  assert.deepEqual(manifests, [
    {
      noteId,
      attachments: [{ ref: draft.refs[1], bytes: white, mime: "image/png" }],
    },
  ]);
  h.db.updateNote(note.id, { content: "Text only" });
  await service.syncNow();
  assert.deepEqual(manifests.at(-1), { noteId, attachments: [] });
});

test("a damaged package holds only its image list and retries even after text sync", async (t) => {
  const h = fixture(t);
  if (!h) return;
  const draft = h.prepare();
  const { noteId } = await h.run(draft);
  const { service, calls, manifests } = syncFixture(t, h, [noteId]);
  const file = path.join(draft.package, draft.refs[0]);
  fs.writeFileSync(file, white);
  const result = await service.syncNow();
  assert.ok(calls.includes("sync"));
  assert.deepEqual(manifests, []);
  assert.deepEqual(result.attachmentStatus.pendingManifest, [
    { noteId: draft.id, title: "Tutorial" },
  ]);
  fs.writeFileSync(file, black);
  const retry = await service.syncNow();
  assert.deepEqual(retry.attachmentStatus.pendingManifest, []);
  assert.equal(manifests[0].attachments[0].ref, draft.refs[0]);
});

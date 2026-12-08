const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { createDb } = require("./harness/db");
const { getUserDataDir } = require("./harness/electronStub");
const DatabaseManager = require("../../src/helpers/database");
const { createNoteFilesSync } = require("../../src/helpers/noteFilesSync");

const digest = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
const current = () => {};
const link = (asset) => `![Screen](${asset.ref})`;

function asset(id, seq, marker) {
  // One red pixel or one blue pixel, each a complete PNG.
  const bytes = Buffer.from(
    marker % 2
      ? "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGM4a20EAAMTATtMehZTAAAAAElFTkSuQmCC"
      : "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNwybkHAAKGAY+XKGiuAAAAAElFTkSuQmCC",
    "base64"
  );
  return {
    ref: `tutorial-${id}-assets/shot-${String(seq).padStart(4, "0")}.png`,
    bytes,
    sha256: digest(bytes),
  };
}

function setup(t) {
  const db = createDb(t);
  if (!db) return;
  db.setActiveAccountId("alice");
  const base = path.join(getUserDataDir(), "mirror");
  const inventories = new Map();
  const resolve = (note) =>
    (inventories.get(note.id) ?? []).filter((image) =>
      (note.enhanced_content || note.content).includes(link(image))
    );
  const service = (getTutorialAssets = resolve, database = db) => {
    const sync = createNoteFilesSync({
      getDatabase: () => database,
      getSpeakerMappings: () => ({}),
      getTutorialAssets,
    });
    t.after(() => sync.disable());
    return sync;
  };
  const save = (images = [], content = images.map(link).join("\n")) => {
    const { note } = db.saveNote("Tutorial", content, "tutorial");
    inventories.set(note.id, images);
    return note;
  };
  const ledger = (id, at = base) => db.getMirrorFiles(fs.realpathSync(at), id);
  return { db, base, service, save, resolve, ledger };
}

test("an old mirror ledger migrates transactionally with its rows, indexes and kind constraint", (t) => {
  const db = createDb(t);
  if (!db) return;
  db.db.exec(`
    DROP TABLE note_mirror_files;
    CREATE TABLE note_mirror_files (
      base_path TEXT NOT NULL, rel_path TEXT NOT NULL, owner_id INTEGER,
      kind TEXT NOT NULL CHECK (kind IN ('note', 'transcript', 'dir')), content_hash TEXT,
      PRIMARY KEY (base_path, rel_path)
    );
    CREATE INDEX idx_note_mirror_files_owner ON note_mirror_files(base_path, owner_id);
    CREATE INDEX custom_mirror_notes ON note_mirror_files(owner_id) WHERE kind = 'note';
    INSERT INTO note_mirror_files VALUES ('/a','dir',1,'dir',NULL), ('/a','dir/n.md',2,'note','n'), ('/b','t.md',2,'transcript','t');
  `);
  const before = db.db
    .prepare("SELECT * FROM note_mirror_files ORDER BY base_path, rel_path")
    .all();
  const indexes = db.db
    .prepare(
      "SELECT name, sql FROM sqlite_schema WHERE type='index' AND tbl_name='note_mirror_files' ORDER BY name"
    )
    .all();
  // A failing copy must roll back even the table rename and custom index.
  db.db.exec(`
    PRAGMA ignore_check_constraints = ON;
    INSERT INTO note_mirror_files VALUES ('/bad','bad',1,'invalid',NULL);
    PRAGMA ignore_check_constraints = OFF;
  `);
  const failed = Object.create(DatabaseManager.prototype);
  assert.throws(() => failed.initDatabase(), /CHECK constraint/);
  failed.db.close();
  assert.equal(
    db.db.prepare("SELECT kind FROM note_mirror_files WHERE base_path='/bad'").pluck().get(),
    "invalid"
  );
  assert.ok(
    db.db
      .prepare(
        "SELECT sql FROM sqlite_schema WHERE name='custom_mirror_notes' AND tbl_name='note_mirror_files'"
      )
      .get()
  );
  assert.equal(
    db.db.prepare("SELECT name FROM sqlite_schema WHERE name='old_note_mirror_files'").get(),
    undefined
  );
  db.db.exec("DELETE FROM note_mirror_files WHERE base_path='/bad'");
  db.db.close();
  const reopened = new DatabaseManager();
  t.after(() => reopened.db.close());
  assert.deepEqual(
    reopened.db.prepare("SELECT * FROM note_mirror_files ORDER BY base_path, rel_path").all(),
    before
  );
  assert.deepEqual(
    reopened.db
      .prepare(
        "SELECT name, sql FROM sqlite_schema WHERE type='index' AND tbl_name='note_mirror_files' ORDER BY name"
      )
      .all(),
    indexes
  );
  const entry = { relPath: "new.png", ownerId: 2, kind: "tutorial_asset", hash: "png" };
  reopened.recordMirrorFile("/a", entry);
  assert.ok(reopened.getMirrorFiles("/a", 2).some((row) => row.kind === "tutorial_asset"));
  assert.throws(
    () => reopened.recordMirrorFile("/a", { ...entry, kind: "unknown" }),
    /CHECK constraint/
  );
});

test("two checked publications with the same title verify the actual Personal placement, ownership and portable bytes", async (t) => {
  const f = setup(t);
  if (!f) return;
  const sync = f.service();
  await sync.enable(f.base);
  const seen = new Set();
  for (const marker of [0xab, 0xc0]) {
    const image = asset(crypto.randomUUID(), 1, marker);
    const note = f.save([image]);
    const file = await sync.publishTutorialChecked(note.id, current);
    assert.equal(file, path.join(f.base, "Private notes", "Personal", `${note.id}-tutorial.md`));
    assert.ok(!seen.has(file));
    seen.add(file);
    assert.match(fs.readFileSync(file, "utf8"), /!\[Screen\]/);
    const png = path.join(path.dirname(file), image.ref);
    assert.deepEqual(
      f.ledger(note.id).sort((a, b) => a.kind.localeCompare(b.kind)),
      [
        {
          ownerId: note.id,
          kind: "note",
          relPath: path.relative(f.base, file).split(path.sep).join("/"),
          hash: digest(fs.readFileSync(file)),
        },
        {
          ownerId: note.id,
          kind: "tutorial_asset",
          relPath: path.relative(f.base, png).split(path.sep).join("/"),
          hash: image.sha256,
        },
      ]
    );
    const portable = path.join(getUserDataDir(), "copy-" + note.id);
    fs.mkdirSync(path.join(portable, path.dirname(image.ref)), { recursive: true });
    fs.copyFileSync(file, path.join(portable, "Tutorial.md"));
    fs.copyFileSync(png, path.join(portable, image.ref));
    const [, ref] = fs
      .readFileSync(path.join(portable, "Tutorial.md"), "utf8")
      .match(/!\[Screen\]\(([^)]+)\)/);
    assert.deepEqual(fs.readFileSync(path.join(portable, ref)), image.bytes);
    const before = fs.statSync(png);
    assert.equal(await sync.publishTutorialChecked(note.id, current), file);
    assert.equal(fs.statSync(png).ino, before.ino);
  }
});

test("deferred saves, reconcile, folder moves and deletion follow the current owned references", async (t) => {
  const f = setup(t);
  if (!f) return;
  const sync = f.service();
  const id = crypto.randomUUID();
  const first = asset(id, 1, 0xfb);
  const second = asset(id, 2, 0xfc);
  const note = f.save([first, second]);
  await sync.enable(f.base);
  const dir = path.dirname(sync.notePath(note.id));
  const png = path.join(dir, first.ref);
  const edited = Buffer.from([0xfa, 0xc8]);
  fs.writeFileSync(png, edited);
  const body = `Edited before\n${link(second)}\nEdited after`;
  sync.writeNote(note); // A stale snapshot queued before the database edit.
  assert.ok(f.db.updateNote(note.id, { content: body }).success);
  await sync.flush();
  assert.ok(fs.readFileSync(sync.notePath(note.id), "utf8").endsWith(body));
  assert.ok(!fs.existsSync(png));
  assert.deepEqual(fs.readFileSync(path.join(path.dirname(png), "edited-shot-0001.png")), edited);

  const remaining = path.join(dir, second.ref);
  fs.unlinkSync(remaining);
  f.db.forgetMirrorFile(
    fs.realpathSync(f.base),
    path.relative(f.base, remaining).split(path.sep).join("/")
  );
  // Matching Markdown alone is insufficient, even when every PNG record is missing.
  sync.disable();
  await sync.enable(f.base, { skipRebuild: true });
  await sync.flush();
  assert.deepEqual(fs.readFileSync(remaining), second.bytes);
  assert.equal(f.ledger(note.id).filter((entry) => entry.kind === "tutorial_asset").length, 1);

  const folder = f.db.createFolder("Archive").folder;
  f.db.db.prepare("UPDATE notes SET folder_id = ? WHERE id = ?").run(folder.id, note.id);
  sync.notesMoved();
  await sync.flush();
  const movedDir = path.join(f.base, "Private notes", "Archive");
  assert.deepEqual(fs.readFileSync(path.join(movedDir, second.ref)), second.bytes);
  assert.ok(!fs.existsSync(remaining));
  f.db.renameFolder(folder.id, "Archive renamed");
  sync.containersChanged();
  await sync.flush();
  const renamedDir = path.dirname(sync.notePath(note.id));
  assert.equal(path.basename(renamedDir), "Archive renamed");
  assert.deepEqual(fs.readFileSync(path.join(renamedDir, second.ref)), second.bytes);
  assert.equal(f.ledger(note.id).length, 2);

  f.db.deleteNote(note.id);
  await assert.rejects(sync.publishTutorialChecked(note.id, current), { code: "note_deleted" });
  sync.deleteNote(note.id);
  await sync.flush();
  assert.deepEqual(f.ledger(note.id), []);
  assert.ok(!fs.existsSync(path.join(renamedDir, path.dirname(second.ref))));
  assert.deepEqual(fs.readFileSync(path.join(path.dirname(png), "edited-shot-0001.png")), edited);
});

test("checked collisions preserve user Markdown and images, even an identical unowned PNG", async (t) => {
  const f = setup(t);
  if (!f) return;
  const sync = f.service();
  await sync.enable(f.base);
  const image = asset(crypto.randomUUID(), 1, 0xfb);
  const note = f.save([image]);
  const file = path.join(f.base, "Private notes", "Personal", `${note.id}-tutorial.md`);
  const png = path.join(path.dirname(file), image.ref);
  fs.mkdirSync(path.dirname(png), { recursive: true });
  fs.writeFileSync(png, image.bytes);
  await assert.rejects(sync.publishTutorialChecked(note.id, current), (e) =>
    e.message.includes(png)
  );
  assert.deepEqual(fs.readFileSync(png), image.bytes);
  assert.deepEqual(f.ledger(note.id), []);
  fs.unlinkSync(png);
  fs.writeFileSync(file, "User Markdown");
  await assert.rejects(sync.publishTutorialChecked(note.id, current), (e) =>
    e.message.includes(file)
  );
  assert.equal(fs.readFileSync(file, "utf8"), "User Markdown");
  fs.renameSync(file, file + ".mine");
  await sync.publishTutorialChecked(note.id, current);
  fs.writeFileSync(png, "external edit");
  await assert.rejects(sync.publishTutorialChecked(note.id, current), /occupied/);
  assert.equal(fs.readFileSync(png, "utf8"), "external edit");
  await sync.rebuild();
  assert.deepEqual(fs.readFileSync(png), image.bytes);
  assert.equal(
    fs.readFileSync(path.join(path.dirname(png), "edited-shot-0001.png"), "utf8"),
    "external edit"
  );
  fs.writeFileSync(png, "second edit");
  f.db.deleteNote(note.id);
  sync.deleteNote(note.id);
  await sync.flush();
  assert.equal(
    fs.readFileSync(path.join(path.dirname(png), "edited-2-shot-0001.png"), "utf8"),
    "second edit"
  );
  assert.equal(fs.readFileSync(file + ".mine", "utf8"), "User Markdown");
});

test("checked writes honor disabled, moved, unavailable, re-enabled and revoked destinations", async (t) => {
  const f = setup(t);
  if (!f) return;
  const sync = f.service();
  const image = asset(crypto.randomUUID(), 1, 0xfe);
  const note = f.save([image]);
  assert.equal(await sync.publishTutorialChecked(note.id, current), null);
  assert.ok(!fs.existsSync(f.base));
  await sync.enable(f.base);
  const oldPath = sync.notePath(note.id);
  const original = fs.readFileSync(oldPath);
  sync.writeNote(note);
  sync.disable();
  f.db.updateNote(note.id, { content: "new " + link(image) });
  const unavailable = path.join(getUserDataDir(), "unavailable");
  fs.writeFileSync(unavailable, "mine");
  await assert.rejects(sync.enable(unavailable));
  await assert.rejects(sync.publishTutorialChecked(note.id, current));
  const next = path.join(getUserDataDir(), "new mirror");
  await sync.setPath(next);
  await sync.flush();
  const file = await sync.publishTutorialChecked(note.id, current);
  assert.ok(file.startsWith(next + path.sep));
  assert.ok(fs.readFileSync(file, "utf8").endsWith("new " + link(image)));
  assert.deepEqual(fs.readFileSync(path.join(path.dirname(file), image.ref)), image.bytes);
  assert.deepEqual(fs.readFileSync(oldPath), original);
  assert.equal(fs.readFileSync(unavailable, "utf8"), "mine");
  const before = fs.readFileSync(file);
  let calls = 0;
  await assert.rejects(
    sync.publishTutorialChecked(note.id, () => {
      if (++calls === 2) sync.disable();
    }),
    /destination changed/
  );
  assert.deepEqual(fs.readFileSync(file), before);
  await assert.rejects(
    sync.publishTutorialChecked(note.id, () => {
      throw new Error("scope revoked");
    }),
    /scope revoked/
  );
});

test("checked failures propagate resolver, validation and containment errors; remote text mirrors alone", async (t) => {
  const f = setup(t);
  if (!f) return;
  const image = asset(crypto.randomUUID(), 1, 0xfb);
  let read = () => {
    throw new Error("missing bound PNG");
  };
  const sync = f.service((note) => read(note));
  await sync.enable(f.base);
  const note = f.save([image]);
  await assert.rejects(sync.publishTutorialChecked(note.id, current), /missing bound PNG/);
  for (const ref of ["../outside.png", "Tutorial-assets/shot-0001.png", image.ref + "\n"]) {
    read = () => [{ ...image, ref }];
    await assert.rejects(sync.publishTutorialChecked(note.id, current), /path/);
  }
  read = () => [{ ...image, bytes: Buffer.from("damaged") }];
  await assert.rejects(sync.publishTutorialChecked(note.id, current), /hash/);
  read = () => [image];
  const dir = path.join(f.base, "Private notes", "Personal");
  const outside = path.join(getUserDataDir(), "outside");
  fs.mkdirSync(outside);
  fs.mkdirSync(dir, { recursive: true });
  fs.symlinkSync(outside, path.join(dir, path.dirname(image.ref)), "dir");
  await assert.rejects(sync.publishTutorialChecked(note.id, current), /directory/);
  assert.deepEqual(fs.readdirSync(outside), []);
  assert.deepEqual(f.ledger(note.id), []);
  fs.unlinkSync(path.join(dir, path.dirname(image.ref)));
  const remote = f.save([], link(image));
  const legacy = f.save([], "![Legacy](Tutorial-assets/shot-0001.png)");
  read = (row) => {
    if (row.id === note.id) throw new Error("missing bound PNG");
    return [];
  };
  await sync.rebuild();
  for (const row of [remote, legacy]) {
    assert.ok(fs.readFileSync(sync.notePath(row.id), "utf8").endsWith(row.content));
    assert.deepEqual(
      f.ledger(row.id).map((e) => e.kind),
      ["note"]
    );
  }
  assert.ok(!fs.existsSync(path.join(dir, path.dirname(image.ref))));
});

for (const fault of ["rename", "ledger", "verification"]) {
  test(`a fresh service replays interrupted PNG publication after ${fault} failure`, async (t) => {
    const f = setup(t);
    if (!f) return;
    const sync = f.service();
    await sync.enable(f.base);
    const image = asset(crypto.randomUUID(), 1, 0xfb);
    const note = f.save([image]);
    const original = f.db.recordMirrorFile.bind(f.db);
    const injected =
      fault === "rename"
        ? t.mock.method(fs, "renameSync", () => {
            throw Object.assign(new Error("volume full"), { code: "ENOSPC" });
          })
        : t.mock.method(f.db, "recordMirrorFile", (base, entry) => {
            if (entry.kind === "tutorial_asset" && entry.hash === image.sha256) {
              if (fault === "ledger") throw new Error("ledger unavailable");
              return original(base, { ...entry, ownerId: note.id + 1 });
            }
            return original(base, entry);
          });
    await assert.rejects(
      sync.publishTutorialChecked(note.id, current),
      /volume full|ledger unavailable|verification failed/
    );
    injected.mock.restore();
    sync.disable();
    const restartedDb = new DatabaseManager();
    // For the two interrupted writes, start under another account: automatic
    // reconciliation cannot repair Alice's files before her checked retry.
    restartedDb.setActiveAccountId(fault === "verification" ? "alice" : "bob");
    t.after(() => restartedDb.db.close());
    const replay = f.service(f.resolve, restartedDb);
    await replay.enable(f.base, { skipRebuild: true });
    await replay.flush();
    restartedDb.setActiveAccountId("alice");
    const file = await replay.publishTutorialChecked(note.id, current);
    const png = path.join(path.dirname(file), image.ref);
    assert.deepEqual(fs.readFileSync(png), image.bytes);
    assert.equal(f.ledger(note.id).length, 2);
    assert.ok(fs.readFileSync(file, "utf8").endsWith(link(image)));
  });
}

test("a checked retry recovers the configured volume and catches up other notes from the outage", async (t) => {
  const f = setup(t);
  if (!f) return;
  const sync = f.service();
  fs.writeFileSync(f.base, "not a directory");
  await assert.rejects(sync.enable(f.base));
  const note = f.save([asset(crypto.randomUUID(), 1, 1)]);
  const other = f.db.saveNote("Other", "during outage").note;
  fs.unlinkSync(f.base);
  const file = await sync.publishTutorialChecked(note.id, current);
  assert.equal(file, sync.notePath(note.id));
  assert.ok(fs.readFileSync(sync.notePath(other.id), "utf8").endsWith(other.content));
  assert.equal(await sync.retryInitialization(), false);
});

test("a changed root symlink cannot send a checked write to either the old or replacement volume", async (t) => {
  const f = setup(t);
  if (!f) return;
  const sync = f.service();
  const old = path.join(getUserDataDir(), "old");
  const moved = path.join(getUserDataDir(), "moved");
  fs.mkdirSync(old);
  fs.mkdirSync(moved);
  fs.symlinkSync(old, f.base, "dir");
  await sync.enable(f.base);
  const note = f.save([asset(crypto.randomUUID(), 1, 1)]);
  fs.unlinkSync(f.base);
  fs.symlinkSync(moved, f.base, "dir");
  await assert.rejects(sync.publishTutorialChecked(note.id, current), /destination changed/);
  assert.deepEqual(fs.readdirSync(old), []);
  assert.deepEqual(fs.readdirSync(moved), []);
});

test("queued deletion and stale saves respect a restored or out-of-scope tutorial", async (t) => {
  const f = setup(t);
  if (!f) return;
  const sync = f.service();
  const image = asset(crypto.randomUUID(), 1, 1);
  const note = f.save([image]);
  await sync.enable(f.base);
  const file = sync.notePath(note.id);
  const png = path.join(path.dirname(file), image.ref);
  f.db.db.prepare("UPDATE notes SET cloud_create_attempted = 1 WHERE id = ?").run(note.id);
  f.db.deleteNote(note.id);
  sync.deleteNote(note.id, note);
  assert.ok(
    f.db.updateNote(note.id, { deleted_at: null, content: "restored " + link(image) }).success
  );
  await sync.publishTutorialChecked(note.id, current);
  await sync.flush();
  assert.ok(fs.readFileSync(file, "utf8").endsWith("restored " + link(image)));
  assert.deepEqual(fs.readFileSync(png), image.bytes);
  sync.writeNote(note);
  f.db.setActiveAccountId("bob");
  sync.accountChanged();
  await assert.rejects(sync.publishTutorialChecked(note.id, current), { code: "note_deleted" });
  await sync.flush();
  assert.deepEqual(fs.readFileSync(png), image.bytes);
});

test("checked completion reads the linked PNG again after the Markdown is published", async (t) => {
  const f = setup(t);
  if (!f) return;
  const sync = f.service();
  await sync.enable(f.base);
  const image = asset(crypto.randomUUID(), 1, 1);
  const note = f.save([image]);
  const original = f.db.recordMirrorFile.bind(f.db);
  const changed = Buffer.from("changed by another program");
  let png;
  t.mock.method(f.db, "recordMirrorFile", (base, entry) => {
    original(base, entry);
    if (entry.kind === "note" && entry.hash !== digest("")) {
      png = path.join(base, path.dirname(entry.relPath), image.ref);
      fs.writeFileSync(png, changed);
    }
  });
  await assert.rejects(sync.publishTutorialChecked(note.id, current), /verification failed/);
  assert.deepEqual(fs.readFileSync(png), changed);
  assert.equal(f.ledger(note.id).find((e) => e.kind === "tutorial_asset").hash, image.sha256);
});

test("a path switch before an awaited publication selects only the new mirror", async (t) => {
  const f = setup(t);
  if (!f) return;
  const sync = f.service();
  await sync.enable(f.base);
  const image = asset(crypto.randomUUID(), 1, 1);
  const note = f.save([image]);
  const writing = sync.publishTutorialChecked(note.id, current);
  const moved = path.join(getUserDataDir(), "moved");
  await sync.setPath(moved);
  const file = await writing;
  assert.equal(file, sync.notePath(note.id));
  assert.ok(file.startsWith(moved + path.sep));
  assert.deepEqual(fs.readFileSync(path.join(path.dirname(file), image.ref)), image.bytes);
  assert.deepEqual(fs.readdirSync(f.base), []);
});

const assert = require("node:assert/strict");
const path = require("node:path");
const { schedule, Simulation } = require("./simulator");
const { exportLibrary, restoreExport } = require("../../../src/helpers/sync/export");
const { hashJson } = require("../../../src/helpers/sync/canonicalJson");
const { contentHash, readInventory } = require("../../../src/helpers/sync/inventory");

schedule(
  "immutable transcript editions cross Postgres with a lost receipt and a branch",
  1903,
  async (s, a, b) => {
    const id = s.create(a, "note", { note_type: "meeting" });
    const record = (mac, name) => {
      const before = s.row(mac, id).fields;
      const note = mac.db.prepare("SELECT id FROM notes WHERE client_note_id=?").get(id);
      mac.manager.updateNote(note.id, {
        transcript: JSON.stringify([
          {
            id: "first-utterance",
            text: "Hello",
            speaker: "one",
            speakerName: name,
            suggestedProfileId: 56,
          },
        ]),
      });
      const after = s.row(mac, id).fields;
      s.model.author(mac.name, id, "edit", before, {
        transcript_edition: after.transcript_edition,
      });
      const edition = s.row(mac, after.transcript_edition);
      s.model.author(mac.name, edition.id, "create", {}, edition.fields);
      return edition.id;
    };
    const seed = record(a, "Original");
    assert.equal((await s.push(a, "lose")).status, "network");
    await s.crash(a);
    await s.quiet();
    const winner = record(a, "First"),
      other = record(b, "Other");
    await s.push(a);
    await s.push(b);
    await s.quiet();
    assert.equal(s.row(b, id).fields.transcript_edition, winner);
    assert.equal(s.row(a, other).fields.parent_edition, seed);
    const inventory = await readInventory({ transport: a.transport, epoch: 1, limit: 1 });
    for (const key of [seed, winner, other])
      assert.equal(inventory.items.get(key).content_hash, contentHash(s.row(a, key)));
    await s.verify();
    s.remove(a, id);
    await s.quiet();
    const late = await s.addMac("After deletion");
    await s.quiet();
    for (const key of [id, seed, winner, other])
      assert.equal(s.row(late, key).deleted, true);
  }
);

schedule(
  "lost create receipt, typing, remote rename, crash, retry, clear and Undo",
  1701,
  async (s, a, b) => {
    const initial = "Café\n\nFirst paragraph.\n";
    const latest = initial + "\n最後の文 — last saved sentence.\n";
    const id = s.create(a, "note", { body: initial });
    assert.equal((await s.push(a, "lose")).status, "network");
    const [created] = await s.serverRows();
    assert.equal(created.fields.body, initial);
    s.edit(a, id, "body", latest);
    await s.pull(b);
    s.edit(b, id, "title", "Renamed on B");
    await s.push(b);
    assert.deepEqual(
      (await s.serverRows()).map((r) => r.fields),
      [{ ...created.fields, title: "Renamed on B" }]
    );
    await s.pull(a);
    await s.crash(a);
    assert.equal((await s.push(a)).results[0].outcome, "applied");
    await s.quiet();
    const fields = { ...created.fields, title: "Renamed on B", body: latest };
    assert.deepEqual(
      (await s.serverRows()).map((r) => r.fields),
      [fields]
    );
    s.edit(a, id, "body", "");
    await s.quiet();
    assert.deepEqual(s.row(b, id).fields, { ...fields, body: "" });
    s.undo(a, id);
    await s.quiet();
    assert.deepEqual(s.row(b, id).fields, fields);
  }
);

schedule(
  "cursor regresses during the second page request, then restore from library and export",
  1702,
  async (s, a, b) => {
    const folder = s.create(a, "folder");
    const notes = Array.from({ length: 5 }, (_, i) =>
      s.create(a, "note", { body: "Retain every byte " + i + " 📝\n" })
    );
    s.edit(a, notes[2], "folder_id", folder);
    await s.push(a);
    while ((await s.pull(a)).more) {
      /* source witnessed the full head */
    }
    const first = await s.pull(b);
    assert.equal(first.more, true);
    assert.equal(first.next_cursor, 2);
    const beforeRestore = await s.serverRows();
    // The handshake for page two is valid. Restore the original empty library
    // just before Postgres takes the snapshot for that same pull request.
    const pull = b.transport.pull;
    b.transport.pull = async (args) => {
      b.transport.pull = pull;
      assert.equal(args.cursor, 2);
      await s.pg.asOwner(
        `with items as (delete from samma.items where library_id=$1),
              changes as (delete from samma.changes where library_id=$1),
              receipts as (delete from samma.writer_receipts where library_id=$1)
         update samma.libraries set last_seq=0,chain_head='' where library_id=$1`,
        [s.library]
      );
      return pull(args);
    };
    const writer = b.engine.status().binding.writer_id;
    assert.equal((await s.pull(b)).status, "ok");
    assert.notEqual(b.engine.status().binding.writer_id, writer);
    assert.equal(b.engine.status().dirty, first.items.length);
    await s.quiet();
    assert.deepEqual(await s.serverRows(), beforeRestore);
    s.remove(a, notes[4]);
    await s.quiet();
    const before = await s.serverRows();
    const c = await s.addMac("Library restore");
    await s.quiet();
    assert.deepEqual(s.rows(c), before);
    const directory = path.join(s.directory, "export");
    exportLibrary({ db: c.manager, directory });
    const fresh = await new Simulation(s.t, s.pg, s.seed, "export target").init();
    const target = await fresh.addMac("Export restore");
    assert.deepEqual(await fresh.serverRows(), []);
    const restored = await restoreExport({
      db: target.manager,
      transport: target.transport,
      directory,
      now: fresh.now,
    });
    assert.equal(restored.notes, 4);
    assert.equal(restored.folders, 1);
    assert.equal(restored.tombstones, 1);
    for (const row of before) {
      fresh.model.author(target.name, row.id, row.deleted ? "delete" : "create", {}, row.fields);
    }
    assert.deepEqual(fresh.rows(target), before);
    await fresh.addMac("Export observer");
    assert.deepEqual(await fresh.verify(), before);
  }
);

schedule(
  "freeze with an offline Mac, retain exact batch, unfreeze and compare inventories",
  1703,
  async (s, a, b) => {
    const id = s.create(a);
    const dead = s.create(a);
    await s.quiet();
    s.remove(a, dead);
    s.edit(b, id, "body", "Offline change");
    assert.equal((await s.push(b, "drop")).status, "network");
    const pending = () =>
      b.db
        .prepare(
          "select writer_id,batch_no,request_bytes,request_hash from sync_ops where state<>'done'"
        )
        .get();
    const queued = pending();
    assert.ok(queued);
    await s.push(a);
    const cutoff = await s.head();
    const state = (value) =>
      s.pg.asOwner("update samma.libraries set state=$1 where library_id=$2", [value, s.library]);
    await state("frozen");
    await s.crash(b);
    assert.equal((await s.push(b)).status, "moved_or_frozen");
    assert.deepEqual(pending(), queued);
    assert.deepEqual(await s.head(), cutoff);
    await state("active");
    const rows = await s.verify();
    assert.equal(s.row(a, id).fields.body, "Offline change");
    const inventory = await readInventory({ transport: a.transport, epoch: 1, limit: 1 });
    assert.equal(inventory.items.size, rows.length);
    for (const mac of [a, b]) {
      const local = s.rows(mac).map((row) => {
        const rev = mac.db
          .prepare("select seq,lifecycle_rev from sync_shadow where item_id=?")
          .get(row.id);
        return {
          id: row.id,
          entity: row.entity,
          deleted: row.deleted,
          ...rev,
          content_hash: contentHash(row),
        };
      });
      assert.equal(hashJson(local), hashJson([...inventory.items.values()]));
    }
  }
);

schedule(
  "account change after a peer folder and tombstone arrive preserves the library",
  1138,
  async (s, a, b) => {
    const note = s.create(a),
      live = s.create(b, "folder"),
      gone = s.create(b, "folder");
    await s.quiet();
    s.remove(b, gone);
    await s.quiet();
    const before = await s.serverRows();
    s.edit(a, note, "body", "Unsent through switch");
    a.manager.setActiveAccountId("other");
    assert.equal((await a.engine.syncUntilQuiet()).status, "suspended");
    assert.deepEqual(await s.serverRows(), before);
    assert.ok(s.row(a, live));
    assert.equal(s.row(a, note).fields.body, "Unsent through switch");
    a.manager.setActiveAccountId(a.activeAccount);
    await s.resumeAfterAccountChange(a);
    await s.quiet();
    assert.equal(s.row(b, note).fields.body, "Unsent through switch");
  }
);

schedule(
  "two Macs round-trip dictation, dictionary, snippets and templates through Postgres",
  1802,
  async (s, a, b) => {
    a.manager.saveTranscription("fixture", "raw");
    a.manager.setDictionary(["École"]);
    a.manager.setSnippets([{ trigger: "hi", replacement: "hello" }]);
    a.manager.createAction("My template", "Description", "Summarize");
    b.manager.setDictionary(["École"]);
    b.manager.setSnippets([{ trigger: "hi", replacement: "hello" }]);
    const expected = s.rows(a);
    assert.deepEqual(expected.map((r) => r.entity).sort(), [
      "dictation",
      "dictionary_word",
      "snippet",
      "template",
    ]);
    for (const row of expected) s.model.author(a.name, row.id, "create", {}, row.fields);
    await s.push(a);
    assert.deepEqual(
      (await s.push(b)).results.map((r) => r.outcome),
      ["equivalent", "equivalent"]
    );
    await s.quiet();
    assert.deepEqual(s.rows(b), expected);
  }
);

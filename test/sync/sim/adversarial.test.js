const test = require("node:test");
const assert = require("node:assert/strict");
const { schedule, Reference } = require("./simulator");

test("oracle rejects unanimous empty replicas and unanimous field loss", () => {
  const model = new Reference("30000000-0000-4000-8000-000000000001");
  const id = "30000000-0000-4000-8000-000000000002";
  const fields = { title: "Only copy", body: "Keep me." };
  model.author("A", id, "create", {}, fields);
  model.committed(
    { writerId: id, batchNo: 1, items: [{ id, set: fields, clear: [] }] },
    { status: "ok", results: [{ id, outcome: "applied", seq: 1 }] }
  );
  assert.throws(() => model.verify([]), /authored item disappeared/);
  assert.throws(
    () => model.verify([{ id, fields: { ...fields, body: "" } }]),
    /lost acknowledged body/
  );
});

schedule("OpenWhispr #3078 typing while first create reply is delayed", 3078, async (s, a, b) => {
  const id = s.create(a);
  const result = await s.push(a, async () => {
    s.edit(a, id, "body", "Saved while creating.");
    await s.pull(b);
    s.edit(b, id, "title", "Other Mac");
    assert.equal((await s.push(b)).results[0].outcome, "applied");
  });
  assert.equal(result.results[0].outcome, "applied");
  assert.equal(a.engine.status().dirty, 1);
  await s.quiet();
  assert.equal(s.row(a, id).fields.body, "Saved while creating.");
  assert.equal(s.row(a, id).fields.title, "Other Mac");
});

schedule(
  "OpenWhispr #2604 deliberate clear then Undo across a remote edit",
  2604,
  async (s, a, b) => {
    const body = "# Draft\n\nCafé 📝\n\nLast saved sentence.\n";
    const id = s.create(a, "note", { body });
    await s.quiet();
    s.edit(a, id, "body", "");
    await s.push(a, "duplicate");
    await s.pull(b);
    assert.equal(s.row(b, id).fields.body, "");
    s.edit(b, id, "title", "Renamed remotely");
    await s.push(b);
    await s.pull(a);
    s.undo(a, id);
    await s.quiet();
    assert.equal(s.row(b, id).fields.body, body);
  }
);

schedule(
  "OpenWhispr #3564 repeated full pulls preserve rows, variants and head",
  3564,
  async (s, a, b) => {
    const id = s.create(a);
    await s.quiet();
    s.edit(a, id, "body", "Overlapping A.");
    s.edit(b, id, "body", "Overlapping B.");
    await s.push(a);
    await s.push(b, "lose");
    await s.quiet();
    const before = s.rows(b);
    assert.equal(before.length, 2);
    const head = await s.head();
    for (let i = 0; i < 3; i++) {
      b.db.prepare("update sync_binding set cursor=0,chain=''").run();
      await s.quiet();
      assert.deepEqual(s.rows(b), before);
      assert.deepEqual(await s.head(), head);
    }
  }
);

schedule(
  "physical clone with an ambiguous create rotates writer and edits independently",
  41,
  async (s, a) => {
    const id = s.create(a);
    assert.equal((await s.push(a, "lose")).status, "network");
    const c = await s.addMac("Clone", a);
    assert.equal((await s.head()).seq, 1);
    await s.crash(a);
    s.edit(c, id, "title", "On the clone");
    s.edit(a, id, "body", "Original Mac");
    await s.quiet();
    assert.equal(s.row(c, id).fields.body, "Original Mac");
    assert.equal(s.row(a, id).fields.title, "On the clone");
  }
);

schedule(
  "folder delete cascades known notes and releases concurrent notes to root",
  42,
  async (s, a, b) => {
    const folder = s.create(a, "folder");
    const id = s.create(a);
    s.edit(a, id, "folder_id", folder);
    await s.quiet();
    const concurrent = s.create(a);
    s.edit(a, concurrent, "folder_id", folder);
    s.remove(b, folder);
    await s.quiet();
    assert.equal(
      (await s.serverRows()).length,
      3,
      "a cascade must not manufacture recovered notes"
    );
    for (const mac of [a, b]) {
      assert.equal(s.row(mac, folder).deleted, true);
      assert.equal(s.row(mac, id).deleted, true);
      assert.equal(s.row(mac, concurrent).deleted, false);
      assert.equal(s.row(mac, concurrent).fields.folder_id, undefined);
    }
  }
);

schedule("independent SQL sessions observe only committed bytes", 43, async (s, a, b) => {
  const id = s.create(a);
  const pid = async (mac) => (await mac.pool.query("select pg_backend_pid() as pid")).rows[0].pid;
  assert.notEqual(await pid(a), await pid(b));
  let checkpoints = 0;
  await s.push(a, {
    afterBegin: async () => {
      s.create(b);
      assert.equal((await s.push(b)).results[0].outcome, "applied");
      checkpoints++;
    },
    beforeCommit: async () => {
      await s.pull(b);
      assert.equal(s.row(b, id), undefined);
      checkpoints++;
    },
  });
  assert.equal(checkpoints, 2);
  await s.pull(b);
  assert.equal(s.row(b, id).fields.body, s.row(a, id).fields.body);
});

schedule("a deferred folder link cannot cancel a local hard delete", 1156, async (s, a, b) => {
  const folder = s.create(a, "folder");
  s.create(a);
  const note = s.create(a);
  s.edit(a, note, "folder_id", folder);
  await s.push(a);
  // Move the folder's latest revision past both notes in pull order.
  const before = s.row(a, folder).fields;
  const local = a.db.prepare("select id from folders where client_folder_id=?").get(folder);
  assert.ok(a.manager.renameFolder(local.id, "Renamed").success);
  s.model.author(a.name, folder, "edit", before, { name: "Renamed" });
  await s.push(a);
  assert.equal((await s.pull(b)).more, true);
  assert.equal(
    b.db.prepare("select parent_id from sync_deferred_links where item_id=?").get(note).parent_id,
    folder
  );
  s.remove(b, note);
  s.remove(a, folder);
  await s.push(a);
  await s.pull(b);
  assert.ok(
    b.db.prepare("select deleted from sync_dirty where item_id=?").get(note)?.deleted ||
      s.row(b, note)?.deleted
  );
  await s.quiet();
  assert.equal(s.row(a, note).deleted, true);
});

schedule(
  "separate Markdown paragraph edits compose byte-for-byte on the primary",
  44,
  async (s, a, b) => {
    const id = s.create(a, "note", { body: "# First\n\nMiddle.\n\nLast." });
    await s.quiet();
    s.edit(a, id, "body", "# Café\n\nMiddle.\n\nLast.");
    s.edit(b, id, "body", "# First\n\nMiddle.\n\nLast 📝.");
    await s.push(a);
    await s.push(b);
    const rows = await s.verify();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].fields.body, "# Café\n\nMiddle.\n\nLast 📝.");
  }
);

schedule(
  "pulling an unacknowledged patch preserves later typing across restart",
  1138,
  async (s, a, b) => {
    const id = s.create(a);
    await s.quiet();
    s.edit(a, id, "title", "Draft");
    s.edit(a, id, "body", "Draft body");
    assert.equal((await s.push(a, "lose")).status, "network");
    s.edit(a, id, "title", "Final");
    s.edit(a, id, "body", "Final body");
    await s.pull(a);
    await s.crash(a);
    const rows = await s.verify();
    assert.equal(rows.length, 1);
    assert.equal(s.row(b, id).fields.title, "Final");
    assert.equal(s.row(b, id).fields.body, "Final body");
  }
);

async function snapshotSingleCreate(s, id) {
  const head = await s.head();
  const before = (
    await s.pg.asOwner(
      "select fields,field_revs,origin from samma.items where library_id=$1 and id=$2",
      [s.library, id]
    )
  ).rows[0];
  const receipt = (
    await s.pg.asOwner(
      "select last_batch_no,request_hash,outcome,at from samma.writer_receipts where library_id=$1",
      [s.library]
    )
  ).rows[0];
  return () =>
    s.pg.asOwner(
      `with rewind_item as (
      update samma.items set fields=$3,field_revs=$4,origin=$5,seq=1 where library_id=$1 and id=$2),
    rewind_receipt as (update samma.writer_receipts set last_batch_no=$6,request_hash=$7,outcome=$8,at=$9 where library_id=$1),
    rewind_changes as (delete from samma.changes where library_id=$1 and seq>1)
    update samma.libraries set last_seq=1,chain_head=$10 where library_id=$1`,
      [
        s.library,
        id,
        before.fields,
        before.field_revs,
        before.origin,
        receipt.last_batch_no,
        receipt.request_hash,
        receipt.outcome,
        receipt.at,
        head.chain,
      ]
    );
}

schedule("a restored Postgres library reuses a parked sequence", 1139, async (s, a, b) => {
  const id = s.create(a, "note", { title: "Original" });
  await s.quiet();
  const restore = await snapshotSingleCreate(s, id);
  s.edit(a, id, "title", "Draft");
  assert.equal((await s.push(a, "lose")).status, "network");
  await s.pull(a);
  assert.equal(
    a.db.prepare("select reason from sync_inbox where item_id=?").get(id).reason,
    "awaiting_ack"
  );
  await restore();
  await s.pull(a);
  assert.equal(a.db.prepare("select seq from sync_shadow where item_id=?").get(id).seq, 1);
  assert.equal(a.engine.status().dirty, 1);
  s.edit(b, id, "body", "B reused sequence 2");
  assert.equal((await s.push(b)).results[0].seq, 2);
  await s.quiet();
  for (const mac of [a, b]) {
    assert.equal(s.row(mac, id).fields.title, "Draft");
    assert.equal(s.row(mac, id).fields.body, "B reused sequence 2");
  }
});

schedule(
  "a verified epoch bump preserves edits on both Macs without a variant",
  1140,
  async (s, a, b) => {
    const id = s.create(a);
    await s.quiet();
    s.edit(b, id, "body", "B ordinary edit");
    await s.push(b);
    s.edit(a, id, "title", "A pending");
    await s.pg.asOwner("update samma.libraries set epoch=epoch+1 where library_id=$1", [s.library]);
    await s.quiet();
    assert.equal((await s.serverRows()).length, 1);
    assert.equal(s.row(a, id).fields.body, "B ordinary edit");
    assert.equal(s.row(b, id).fields.title, "A pending");
  }
);

schedule(
  "a lower-sequence restored branch keeps the remote primary and the losing body",
  1141,
  async (s, a, b) => {
    const id = s.create(a);
    await s.quiet();
    const restore = await snapshotSingleCreate(s, id);
    for (const body of ["A1", "A2", "A3"]) {
      s.edit(a, id, "body", body);
      await s.push(a);
      await s.pull(a);
    }
    await restore();
    s.edit(b, id, "title", "B title");
    s.edit(b, id, "body", "B body");
    assert.equal((await s.push(b)).results[0].seq, 2);
    await s.quiet();
    const rows = await s.serverRows();
    assert.equal(rows.length, 2);
    const primary = rows.find((r) => r.id === id);
    assert.equal(primary.fields.title, "B title");
    assert.equal(primary.fields.body, "B body");
    assert.equal(rows.find((r) => r.id !== id).fields.body, "A3");
  }
);

schedule("a clone and its source publish one equivalent pull variant", 4264, async (s, a, b) => {
  const id = s.create(a);
  await s.quiet();
  s.edit(a, id, "body", "Offline copy");
  const clone = await s.addMac("Clone", a);
  s.edit(b, id, "body", "Committed edit");
  await s.push(b);
  await s.pull(a);
  await s.pull(clone);
  const first = (await s.push(a)).results;
  const second = (await s.push(clone)).results;
  assert.equal(first.length, 1);
  assert.equal(first[0].outcome, "applied");
  assert.equal(second.length, 1);
  assert.equal(second[0].outcome, "equivalent");
  assert.equal(second[0].id, first[0].id);
  assert.equal(second[0].seq, first[0].seq);
  await s.quiet();
  assert.equal((await s.serverRows()).length, 2);
  assert.equal(s.row(b, first[0].id).fields.body, "Offline copy");
});

schedule(
  "hard delete concurrent with a folder move retains the filed recovery",
  90007,
  async (s, a, b) => {
    const id = s.create(a);
    const folder = s.create(b, "folder");
    await s.quiet();
    s.remove(a, id);
    assert.equal(s.row(a, id), undefined);
    s.edit(b, id, "folder_id", folder);
    await s.push(a);
    await s.quiet();
    const notes = (await s.serverRows()).filter((r) => r.entity === "note");
    assert.equal(notes.length, 2);
    const recovered = notes.find((r) => r.id !== id);
    assert.equal(recovered.fields.folder_id, folder);
    assert.equal(recovered.fields.title, "Recovered: Title 1");
    assert.equal(notes.find((r) => r.id === id).deleted, true);
  }
);

schedule(
  "undo after a conflicting first create restores the body the deleting clone saw",
  12345707,
  async (s, a) => {
    const id = s.create(a);
    const clone = await s.addMac("Clone", a);
    s.edit(clone, id, "title", "Clone title");
    await s.push(clone);
    s.remove(clone, id);
    s.edit(a, id, "body", "Unaccepted draft");
    assert.equal((await s.push(a, "lose")).status, "network");
    await s.push(clone);
    assert.equal(a.db.prepare("SELECT 1 FROM sync_shadow WHERE item_id=?").get(id), undefined);
    s.undo(a, id);
    assert.equal(s.model.intents.at(-1).op, "undo_to_base");
    await s.quiet();
    assert.ok(s.row(a, id).deleted);
  }
);

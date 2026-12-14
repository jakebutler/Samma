const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { Pool } = require("pg");
const { startPgCluster } = require("../harness/pgCluster");
const { createPgTransport } = require("../../../src/helpers/sync/transport/pgTransport");
const { createSyncEngine } = require("../../../src/helpers/sync/engine");
const { mergeMarkdown } = require("../../../src/helpers/sync/merge/markdownMerge");
const { withTranscriptSegmentIds } = require("../../../src/utils/transcriptSegmentIds");
const { hashJson } = require("../../../src/helpers/sync/canonicalJson");
const variants = require("../../../src/helpers/sync/merge/variants");
const { uuidv5 } = require("../../../src/helpers/sync/ids");
const journal = require("../../../src/helpers/sync/journal");
const { Reference } = require("./reference");

let userData;
const originalLoad = Module._load;
Module._load = function (request, ...args) {
  if (request === "electron")
    return {
      app: { getPath: () => userData, getAppPath: () => process.cwd(), isReady: () => false },
    };
  return originalLoad.call(this, request, ...args);
};
process.env.NODE_ENV = "test";
const DatabaseManager = require("../../../src/helpers/database");
Module._load = originalLoad;

const NS = "d0fcbbe8-778e-43e8-a68f-688112953424";
const summaryKeys = [
  "enhanced_content",
  "enhancement_prompt",
  "enhancement_template_id",
  "enhanced_at_content_hash",
];
const byId = (a, b) => a.id.localeCompare(b.id);
function projection(mac) {
  // Read actual editor columns and resolve integer FKs locally. A broken
  // adapter must not be able to hide the same loss on all Macs.
  const notes = mac.db
    .prepare(
      `select n.*, f.client_folder_id as parent from notes n
    left join folders f on f.id=n.folder_id`
    )
    .all()
    .map((n) => {
      const fields = {
        title: n.title,
        body: n.content,
        created_at: n.created_at,
        note_type: n.note_type,
      };
      for (const key of ["calendar_event_id", "meeting_type", "audio_duration_seconds"])
        if (n[key] != null) fields[key] = n[key];
      if (n.participants != null) fields.participants = JSON.parse(n.participants);
      if (n.people_present != null) fields.people_present = JSON.parse(n.people_present);
      if (n.transcript) {
        const segments = JSON.parse(n.transcript, (key, value) =>
          key === "suggestedProfileId" ? undefined : value
        );
        fields.transcript_edition = uuidv5(
          mac.binding.library_id,
          n.client_note_id + ":" + hashJson(withTranscriptSegmentIds(segments))
        );
      }
      if (n.parent != null) fields.folder_id = n.parent;
      if (summaryKeys.some((key) => n[key] != null))
        fields.summary = Object.fromEntries(summaryKeys.map((key) => [key, n[key]]));
      return {
        id: n.client_note_id,
        entity: "note",
        deleted: !!n.deleted_at,
        fields: n.deleted_at ? {} : fields,
      };
    });
  const folders = mac.db
    .prepare(
      `select f.*, p.client_folder_id as parent from folders f
    left join folders p on p.id=f.parent_folder_id`
    )
    .all()
    .map((f) => {
      const fields = { name: f.name, sort_order: f.sort_order };
      if (f.parent) fields.parent_id = f.parent;
      if (f.is_default && f.default_key) fields.default_key = f.default_key;
      return {
        id: f.client_folder_id,
        entity: "folder",
        deleted: !!f.deleted_at,
        fields: f.deleted_at ? {} : fields,
      };
    });
  const accountRows = [];
  for (const [entity, table, columns] of [
    [
      "dictation",
      "transcriptions",
      ["text", "raw_text", "provider", "model", "audio_duration_ms", "status", "created_at"],
    ],
    [
      "conversation",
      "(SELECT c.*,n.client_note_id AS source_note_id,c.parent_client_conversation_id AS fork_parent_id FROM agent_conversations c LEFT JOIN notes n ON n.id=c.note_id)",
      [
        "title",
        "archived_at",
        "source_note_id",
        "fork_parent_id",
        "fork_message_count",
        "fork_context",
        "created_at",
      ],
    ],
    [
      "message",
      "(SELECT a.id,c.client_conversation_id AS conversation_id,a.role,a.content,a.metadata,a.turn_client_id AS turn_id,a.predecessor_client_id AS predecessor_id,a.created_at FROM agent_messages a JOIN agent_conversations c ON c.id=a.conversation_id)",
      ["conversation_id", "role", "content", "metadata", "turn_id", "predecessor_id", "created_at"],
    ],
    ["dictionary_word", "custom_dictionary", ["word", "source"]],
    ["snippet", "snippets", ["trigger", "replacement"]],
    [
      "template",
      "actions",
      ["kind", "name", "description", "prompt", "sections", "icon", "sort_order", "output"],
    ],
  ]) {
    const records = mac.db
      .prepare(
        `SELECT m.item_id,r.* FROM sync_membership m LEFT JOIN ${table} r ON r.id=m.local_id WHERE m.entity=?`
      )
      .all(entity);
    for (const row of records) {
      const deleted = !row.id || !!row.deleted_at;
      const fields = {};
      if (!deleted)
        for (const name of columns) {
          if (row[name] != null)
            fields[name === "replacement" ? "body" : name] = ["sections", "metadata"].includes(name)
              ? JSON.parse(row[name])
              : row[name];
        }
      accountRows.push({ id: row.item_id, entity, deleted, fields });
    }
  }
  const editions = mac.db
    .prepare(
      `SELECT m.item_id,e.fields FROM sync_membership m
    LEFT JOIN sync_transcript_editions e ON e.id=m.local_id WHERE m.entity='transcript_edition'`
    )
    .all()
    .map((r) => ({
      id: r.item_id,
      entity: "transcript_edition",
      deleted: !r.fields,
      fields: JSON.parse(r.fields || "{}"),
    }));
  return [...notes, ...folders, ...accountRows, ...editions]
    .filter((row) => !mac.privateIds.has(row.id) && !mac.detached.has(row.id))
    .sort(byId);
}

function scheduler(seed) {
  let state = seed >>> 0;
  return (choices) => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return choices[Math.floor((state / 2 ** 32) * choices.length)];
  };
}

class Simulation {
  constructor(t, pg, seed, name) {
    this.t = t;
    this.pg = pg;
    this.seed = seed;
    this.pick = scheduler(seed);
    this.pickPlacement = scheduler(Math.imul(seed, 2654435761));
    this.library = uuidv5(NS, name);
    this.model = new Reference();
    // Observe only the parent/child identity. The oracle still requires the
    // authored bytes on the wire, or a later editor action that replaced them.
    const create = variants.createVariant;
    t.mock.method(variants, "createVariant", (args) => {
      const child = create(args);
      if (args.binding.library_id === this.library) {
        const kind = args.recovered ? "recovered" : "variant";
        let suffix = args.writerId + ":" + args.batchNo;
        if (args.serverSeq != null) suffix = "seq:" + args.serverSeq;
        else if (args.pullSeq != null) suffix = "seq:" + args.pullSeq + ":" + hashJson(args.fields);
        assert.equal(child, uuidv5(this.library, `${kind}:${args.itemId}:${suffix}`));

        if (!this.model.generatedBodies.has(child))
          this.model.generatedBodies.set(child, args.fields.body);
        if (!this.model.copies.has(args.itemId)) this.model.copies.set(args.itemId, new Set());
        this.model.copies.get(args.itemId).add(child);
      }
      return child;
    });
    this.serial = 0;
    this.time = Date.UTC(2026, 0, 1);
    this.macs = [];
    this.trace = [];
    this.directory = fs.mkdtempSync(path.join(os.tmpdir(), "samma-sim-"));
    this.now = () => new Date(this.time).toISOString();
    t.after(async () => {
      for (const m of this.macs) {
        if (m.db?.open) m.db.close();
        await m.pool.end();
      }
      fs.rmSync(this.directory, { recursive: true, force: true });
    });
  }

  async init() {
    await this.pg.asOwner("insert into samma.libraries(library_id) values ($1)", [this.library]);
    this.instance = (
      await this.pg.asOwner("select instance_id from samma.instance")
    ).rows[0].instance_id;
    return this;
  }

  mark(mac, action) {
    this.time++;
    this.trace.push(mac.name + " " + action);
  }

  async addMac(name, source, signedOut = false) {
    const auth = await this.pg.enrol(this.library, name);
    const pool = new Pool({ ...this.pg.pool.options, max: 1 });
    const stableDevice = uuidv5(this.library, "device:" + name);
    await this.pg.asOwner("update samma.devices set device_id=$1 where device_id=$2", [
      stableDevice,
      auth.deviceId,
    ]);
    const transport = createPgTransport({ ...auth, pool });
    const mac = {
      name,
      pool,
      dir: path.join(this.directory, name),
      store: source?.store ?? new Map(),
      history: new Map(),
      privateIds: new Set(source?.privateIds),
      detached: new Map(source?.detached),
      activeAccount: source ? source.activeAccount : signedOut ? null : "owner",
      binding: {
        library_id: this.library,
        instance_id: this.instance,
        device_id: stableDevice,
        writer_id: uuidv5(this.library, name),
      },
    };
    this.macs.push(mac);
    fs.mkdirSync(mac.dir);
    if (source) {
      // Checkpoint a consistent disk image, including any ambiguous frozen batch.
      source.db.pragma("wal_checkpoint(TRUNCATE)");
      fs.copyFileSync(source.db.name, path.join(mac.dir, path.basename(source.db.name)));
    }
    mac.transport = {
      ...transport,
      push: async (request) => {
        for (const item of request.items) {
          assert.ok(
            mac.db
              .prepare(
                "select 1 from sync_membership where library_id=? and entity=? and item_id=?"
              )
              .get(this.library, item.entity, item.id),
            "unowned item left " + mac.name
          );
          assert.ok(!mac.privateIds.has(item.id), "private row left " + mac.name);
        }
        const fault = mac.fault;
        mac.fault = null;
        const network = () => Object.assign(new Error("scheduled fault"), { code: "network" });
        if (fault === "drop") throw network();
        // Explicit transaction boundaries on the real pg client. A schedule may
        // run another Mac after BEGIN or before COMMIT, without clocks or sleeps.
        let delivery = transport;
        if (fault?.afterBegin || fault?.beforeCommit) {
          const gatedPool = {
            connect: async () => {
              const client = await pool.connect();
              return {
                release: (discard) => client.release(discard),
                query: async (sql, ...args) => {
                  if (sql.text === "commit") await fault.beforeCommit?.();
                  const result = await client.query(sql, ...args);
                  if (sql.text === "begin") await fault.afterBegin?.();
                  return result;
                },
              };
            },
          };
          delivery = createPgTransport({ ...auth, pool: gatedPool });
        }
        const reply = await delivery.push(request);
        this.model.committed(request, reply);
        if (fault === "lose") throw network();
        if (fault === "duplicate") {
          const again = await transport.push(request);
          this.model.committed(request, again);
          assert.deepEqual(again, reply);
        }
        if (typeof fault === "function") await fault(reply);
        this.model.deliveries.push({ request, reply });
        return reply;
      },
    };
    this.open(mac, !source);
    const formerWriter = mac.engine.status().binding.writer_id;
    await this.pull(mac); // Launch and exercise the actual path/inode writer store.
    if (source) {
      assert.notEqual(
        mac.engine.status().binding.writer_id,
        formerWriter,
        "undetected database clone"
      );
      assert.equal(source.engine.status().binding.writer_id, formerWriter);
    }
    return mac;
  }

  open(mac, first = false) {
    userData = mac.dir;
    mac.manager = new DatabaseManager();
    mac.db = mac.manager.db;
    if (mac.activeAccount) mac.manager.setActiveAccountId(mac.activeAccount, { atLaunch: true });
    if (first) {
      // Keep the private canary outside the stand-in used by signed-out claims.
      mac.manager.setActiveAccountId("owner");
      mac.canary = uuidv5(this.library, "private:" + mac.name);
      mac.db
        .prepare(
          "insert into notes(client_note_id,title,content,space_id) values (?,'Private','Never send',?)"
        )
        .run(mac.canary, mac.manager.getPrivateSpaceId());
      mac.privateIds = new Set(projection(mac).map((row) => row.id));
      mac.manager.setActiveAccountId(mac.activeAccount);
      mac.manager.setActiveWorkspaceScope({ activeWorkspaceId: "sync-library" });
    }
    mac.engine = createSyncEngine({
      db: mac.manager,
      binding: mac.binding,
      transport: mac.transport,
      now: this.now,
      uuid: () => uuidv5(this.library, "writer:" + ++this.serial),
      writerIdStore: mac.store,
      maxPullItems: 2,
      mergeMarkdown,
    });
    if (first) {
      const edit = mac.db
        .prepare("update notes set content='Still private after binding' where client_note_id=?")
        .run(mac.canary);
      assert.equal(edit.changes, 1);
    }
  }

  async crash(mac) {
    this.mark(mac, "crash/reopen");
    const writer = mac.engine.status().binding.writer_id;
    mac.db.close();
    this.open(mac);
    assert.equal(mac.store.get(mac.db.name + ":" + fs.statSync(mac.db.name).ino), writer);
    // Initialization runs lazily on the next sync operation.
  }

  rows(mac) {
    return projection(mac);
  }
  row(mac, id) {
    return this.rows(mac).find((r) => r.id === id);
  }

  create(mac, entity = "note", args = {}) {
    this.mark(mac, "create " + entity);
    const n = ++this.serial;
    const id = uuidv5(this.library, entity + ":" + n);
    const fields =
      entity === "note"
        ? {
            title: "Title " + n,
            body: "Paragraph " + n,
            note_type: "personal",
            created_at: this.now(),
            ...args,
          }
        : { name: "Folder " + n, sort_order: 0, ...args };
    const space = mac.engine.status().binding.space_id;
    if (entity === "note")
      mac.db
        .prepare(
          "insert into notes(client_note_id,title,content,note_type,created_at,space_id,enhanced_content) values (?,?,?,?,?,?,?)"
        )
        .run(
          id,
          fields.title,
          fields.body,
          fields.note_type,
          fields.created_at,
          space,
          fields.summary?.enhanced_content ?? null
        );
    else
      mac.db
        .prepare("insert into folders(client_folder_id,name,sort_order,space_id) values (?,?,?,?)")
        .run(id, fields.name, fields.sort_order, space);
    this.model.author(mac.name, id, "create", {}, fields);
    return id;
  }

  // A user departure or deletion discards the note's library placement even
  // while the editor shows root waiting for its parent in this Private.
  noteFieldsBeforeDeparture(mac, id, fields) {
    if (fields.folder_id != null) return fields;
    const link = mac.db
      .prepare(
        "SELECT parent_id FROM sync_deferred_links WHERE entity='note' AND item_id=? AND field='folder_id'"
      )
      .get(id);
    return link ? { ...fields, folder_id: link.parent_id } : fields;
  }

  // Exercise real local placement writes against a known shared note. The
  // oracle records the intended server delete separately from the editor row.
  async spaceAction(mac, id, action) {
    this.mark(mac, action + " " + id);
    const before = this.noteFieldsBeforeDeparture(mac, id, this.row(mac, id).fields);
    const bound = mac.engine.status().binding;
    const kind = action.includes("team") ? "team" : "private";
    const sameOwner = action === "same-account Private";
    const account = sameOwner || kind === "team" ? bound.account_id : "another-account";
    const space = Number(
      mac.db
        .prepare(
          "INSERT INTO spaces(kind,name,workspace_id,account_id,client_space_id) VALUES (?,?,?,?,?)"
        )
        .run(kind, action, "workspace-" + id, account, uuidv5(this.library, "space:" + id))
        .lastInsertRowid
    );
    const move = (dest) =>
      mac.db
        .prepare("UPDATE notes SET space_id=?,folder_id=NULL WHERE client_note_id=?")
        .run(dest, id);
    if (action === "legacy team") {
      mac.manager.upsertNoteFromCloud(
        {
          id: uuidv5(this.library, "cloud:" + id),
          client_note_id: id,
          title: before.title,
          content: "legacy team bytes",
          created_at: before.created_at,
          updated_at: this.now(),
          space_id: "team",
        },
        null,
        space
      );
    } else if (action.startsWith("user")) move(space);
    else
      journal.withOrigin(mac.db, "maintenance", () =>
        mac.db
          .prepare("UPDATE notes SET space_id=?,account_id=?,folder_id=NULL WHERE client_note_id=?")
          .run(space, account, id)
      );
    assert.equal(
      mac.db.prepare("SELECT space_id FROM notes WHERE client_note_id=?").get(id).space_id,
      space
    );
    if (sameOwner) {
      if (before.folder_id)
        this.model.author(mac.name, id, "edit", before, { folder_id: undefined });
      this.edit(mac, id, "body", "same-account edit " + id);
      return;
    }
    const body = "destination edit " + id;
    mac.db.prepare("UPDATE notes SET content=? WHERE client_note_id=?").run(body, id);
    const localOnly = kind === "private";
    if (localOnly) await this.resumeAfterAccountChange(mac);
    const legacyImport = action === "legacy team" && this.pickPlacement([true, false]);
    const returned = action === "user team and back" || legacyImport;
    mac.detached.set(id, { space, body, privateBody: body, localOnly, returned });
    this.model.author(mac.name, id, localOnly ? "detach" : "delete", before, {});
    if (returned) {
      if (legacyImport) {
        this.mark(mac, "legacy return and explicit import");
        mac.manager.upsertNoteFromCloud(
          {
            id: uuidv5(this.library, "cloud:" + id),
            client_note_id: id,
            title: before.title,
            content: body,
            created_at: before.created_at,
            updated_at: this.now(),
          },
          null,
          bound.space_id
        );
        assert.equal(
          mac.db.prepare("SELECT space_id FROM notes WHERE client_note_id=?").get(id).space_id,
          bound.space_id
        );
        mac.engine.importLocal({ notes: [id] });
      } else move(bound.space_id);
      const fresh = uuidv5(this.library, "reentry:" + id);
      assert.equal(this.row(mac, fresh).fields.body, body);
      this.model.author(mac.name, fresh, "create", {}, this.row(mac, fresh).fields);
    }
  }

  async resumeAfterAccountChange(mac, space = mac.engine.status().binding.space_id) {
    assert.equal(mac.engine.status().state, "suspended");
    assert.deepEqual(await mac.engine.syncUntilQuiet(), {
      status: "suspended",
      reason: "account_change",
    });
    await mac.engine.resume(space);
    assert.equal(mac.engine.status().state, "active");
  }

  async claimAndResume(mac, action) {
    this.mark(mac, action);
    const original = mac.engine.status().binding.space_id;
    const claimed = this.create(mac);
    const trashed = this.create(mac);
    assert.equal((await mac.engine.syncUntilQuiet()).status, "quiet");
    const before = this.row(mac, trashed).fields;
    mac.db.prepare("UPDATE notes SET deleted_at=? WHERE client_note_id=?").run(this.now(), trashed);
    this.model.author(mac.name, trashed, "delete", before, {});
    if (this.pickPlacement([true, false]))
      assert.equal((await this.push(mac, this.pickPlacement(["drop", "lose"]))).status, "network");
    mac.activeAccount = "owner";
    mac.manager.setActiveAccountId(mac.activeAccount);
    mac.manager.setActiveWorkspaceScope({ activeWorkspaceId: "sync-library" });
    const target = mac.manager.getPrivateSpaceId();
    if (action === "claim stand-in") {
      assert.equal(
        mac.manager._claimStandInNotes(original, target, mac.activeAccount, new Map()).notes,
        2
      );
    } else {
      mac.db.exec("INSERT OR IGNORE INTO device_accounts(account_id) VALUES ('previous')");
      const local = mac.db.prepare("SELECT id FROM notes WHERE client_note_id=?").get(claimed);
      const moved = mac.manager.moveDeviceNotesToPrivate({
        noteIds: [local.id],
        workspaceId: "sync-library",
      });
      assert.deepEqual(
        moved.moved.map((n) => n.space_id),
        [target]
      );
    }
    await this.resumeAfterAccountChange(mac, target);
    assert.equal((await mac.engine.syncUntilQuiet()).status, "quiet");
    assert.ok((await this.serverRows()).find((r) => r.id === trashed)?.deleted);
    assert.equal(this.row(mac, claimed).deleted, false);
  }

  async restoreFrozen(mac, entity) {
    this.mark(mac, "restore frozen " + entity);
    const id = this.create(mac, entity);
    const child = entity === "folder" && this.create(mac);
    if (child) this.edit(mac, child, "folder_id", id);
    assert.equal((await mac.engine.syncUntilQuiet()).status, "quiet");
    const before = this.row(mac, id).fields;
    const table = entity + "s";
    const key = "client_" + entity + "_id";
    const local = mac.db.prepare(`SELECT id FROM ${table} WHERE ${key}=?`).get(id).id;
    const trash = mac.db.prepare(`UPDATE ${table} SET deleted_at=? WHERE id=?`);
    trash.run(this.now(), local);
    this.model.author(mac.name, id, "delete", before, {});
    assert.equal((await this.push(mac, this.pickPlacement(["drop", "lose"]))).status, "network");
    // The production trigger calls this UUID source when the delete is frozen.
    mac.db.function("sync_fresh_id", () => uuidv5(this.library, "restore:" + id));
    trash.run(null, local);
    const fresh = mac.db.prepare(`SELECT ${key} AS id FROM ${table} WHERE id=?`).get(local).id;
    assert.notEqual(fresh, id);
    this.model.author(mac.name, fresh, "create", {}, before);
    if (child) this.model.author(mac.name, child, "edit", { folder_id: id }, { folder_id: fresh });
    assert.equal((await mac.engine.syncUntilQuiet()).status, "quiet");
    const rows = await this.serverRows();
    assert.ok(rows.find((r) => r.id === id)?.deleted);
    assert.deepEqual(rows.find((r) => r.id === fresh).fields, before);
    if (child) assert.equal(rows.find((r) => r.id === child).fields.folder_id, fresh);
  }

  async accountChange(mac, peer) {
    // Give the scheduled action an attached member even if the editor is empty.
    const id = this.create(mac);
    // Deleting an unpublished create cancels it locally. Start with a server
    // identity so each trash, hard delete and departure must reach the peer.
    assert.equal((await mac.engine.syncUntilQuiet()).status, "quiet");
    const { cursor, space_id: original } = mac.engine.status().binding;
    const pull = mac.transport.pull;
    mac.transport.pull = async (args) => {
      const page = await pull(args);
      this.mark(mac, "account switch during pull");
      mac.manager.setActiveAccountId("other");
      mac.manager.setActiveAccountId(mac.activeAccount);
      return page;
    };
    try {
      assert.equal((await mac.engine.pullOnce()).status, "suspended");
    } finally {
      mac.transport.pull = pull;
    }
    assert.equal(mac.engine.status().binding.cursor, cursor);
    const action = this.pickPlacement([
      "edit",
      "hard delete",
      "soft delete",
      "trash and restore",
      "user team",
    ]);
    this.mark(mac, "suspended " + action);
    if (action === "edit") this.edit(mac, id, "body", "Suspended draft " + id);
    else if (action === "hard delete") this.remove(mac, id);
    else if (action === "user team") await this.spaceAction(mac, id, action);
    else {
      const before = this.row(mac, id).fields;
      const trash = mac.db.prepare("UPDATE notes SET deleted_at=? WHERE client_note_id=?");
      trash.run(this.now(), id);
      if (action === "trash and restore") {
        trash.run(null, id);
        this.edit(mac, id, "body", "Restored draft " + id);
      } else this.model.author(mac.name, id, "delete", before, {});
    }
    this.create(peer);
    await this.push(peer);
    let target = original;
    if (this.pickPlacement([false, true]))
      target = Number(
        mac.db
          .prepare(
            "INSERT INTO spaces(kind,name,workspace_id,account_id,client_space_id) VALUES ('private','Resume',?,?,?)"
          )
          .run("resume-" + id, mac.activeAccount, uuidv5(this.library, "resume:" + id))
          .lastInsertRowid
      );
    return () => this.resumeAfterAccountChange(mac, target);
  }

  edit(mac, id, field, value, op = "edit") {
    this.mark(mac, "edit " + id + " " + field);
    const before = this.row(mac, id).fields;
    const { id: local, space_id: originalSpace } = mac.db
      .prepare("select id,space_id from notes where client_note_id=? and deleted_at is null")
      .get(id);
    let changes;
    let deferredFolder;
    let targetFolder;
    if (field === "body") {
      mac.history.set(id, before.body);
      changes = value === "" ? { clear_fields: ["content"] } : { content: value };
    } else if (field === "summary") {
      changes = value
        ? { enhanced_content: value.enhanced_content }
        : { clear_fields: ["enhanced_content"] };
    } else if (field === "folder_id") {
      if (!before.folder_id) {
        deferredFolder = mac.db
          .prepare(
            `SELECT link.parent_id FROM sync_deferred_links link
           WHERE link.entity='note' AND item_id=? AND field='folder_id'
           AND NOT EXISTS (SELECT 1 FROM folders WHERE client_folder_id=link.parent_id AND deleted_at IS NULL AND space_id=?)`
          )
          .get(id, originalSpace)?.parent_id;
      }
      targetFolder =
        value &&
        mac.db.prepare("SELECT id,space_id FROM folders WHERE client_folder_id=?").get(value);
      changes = { folder_id: targetFolder?.id ?? null };
    } else changes = { [field]: value };
    const saved = mac.manager.updateNote(local, changes);
    assert.ok(saved.success, saved.error);
    if (deferredFolder) {
      assert.equal(
        mac.db
          .prepare(
            "SELECT 1 FROM sync_deferred_links WHERE entity='note' AND item_id=? AND field='folder_id'"
          )
          .get(id),
        undefined,
        "explicit folder move did not cancel its deferred link"
      );
    }
    // DatabaseManager files a note in the selected folder's space. An
    // ordinary folder edit can therefore be a user departure in its own right.
    if (
      targetFolder &&
      targetFolder.space_id !== originalSpace &&
      targetFolder.space_id !== mac.engine.status().binding.space_id
    ) {
      // Leaving deletes the library member, including its deferred placement.
      if (deferredFolder) before.folder_id = deferredFolder;
      mac.detached.set(id, {
        space: targetFolder.space_id,
        body: before.body,
        localOnly: false,
        returned: false,
      });
      this.model.author(mac.name, id, "delete", before, {});
      return;
    }
    this.model.author(mac.name, id, op, before, { [field]: value }, deferredFolder);
  }

  undo(mac, id) {
    assert.ok(mac.history.has(id));
    const body = mac.history.get(id);
    const base = mac.db
      .prepare(
        "SELECT json_extract(fields,'$.body') AS body FROM sync_shadow WHERE entity='note' AND item_id=? AND deleted=0"
      )
      .get(id);
    const pending = mac.db
      .prepare("SELECT writer_id,batch_no FROM sync_ops WHERE state='sent'")
      .get();
    const receipt = pending && this.model.receipts.get(pending.writer_id + ":" + pending.batch_no);
    const index = receipt?.request.items.findIndex((item) => item.id === id) ?? -1;
    const result = receipt?.reply.results[index];
    const accepted = ["equivalent", "applied"].includes(result?.outcome);
    // A cloned Mac can publish our new note before our first acknowledgement.
    // A create conflict reports the actual common body even without a shadow.
    const conflictBase =
      result?.outcome === "conflict" && receipt.request.items[index].op === "create"
        ? result.server.fields.body
        : undefined;
    const committedBody =
      (accepted ? receipt.request.items[index].set.body : undefined) ??
      base?.body ??
      conflictBase ??
      this.model.generatedBodies.get(id);
    // Undo still supersedes the typed draft. Restoring its acknowledged
    // base creates no new body edit to preserve against a concurrent write.
    this.edit(mac, id, "body", body, committedBody === body ? "undo_to_base" : "edit");
  }

  remove(mac, id) {
    this.mark(mac, "delete " + id);
    const row = this.row(mac, id);
    const note = row.entity === "note";
    const local = mac.db
      .prepare(
        note
          ? "select id from notes where client_note_id=?"
          : "select id from folders where client_folder_id=?"
      )
      .get(id);
    const childFolderIds = new Set([
      id,
      ...(!note
        ? this.rows(mac)
            .filter((r) => r.fields.parent_id === id)
            .map((r) => r.id)
        : []),
    ]);
    const children = note
      ? []
      : this.rows(mac).filter(
          (r) => !r.deleted && (r.fields.parent_id === id || childFolderIds.has(r.fields.folder_id))
        );
    if (note) row.fields = this.noteFieldsBeforeDeparture(mac, id, row.fields);
    // A later, explicit editor folder delete also removes its local-only children.
    if (!note) {
      const filed = mac.db.prepare(`SELECT f.client_folder_id AS parent FROM notes n
        JOIN folders f ON f.id=n.folder_id WHERE n.client_note_id=?`);
      for (const [itemId, entry] of mac.detached)
        if (childFolderIds.has(filed.get(itemId)?.parent))
          mac.detached.set(itemId, { ...entry, deletedByEditor: true });
    }
    const removedNotes = new Set(
      note ? [id] : children.filter((r) => r.entity === "note").map((r) => r.id)
    );
    for (const edition of this.rows(mac))
      if (edition.entity === "transcript_edition" && removedNotes.has(edition.fields.note_id))
        this.model.author(mac.name, edition.id, "delete", edition.fields, {});
    const result = note ? mac.manager.deleteNote(local.id) : mac.manager.deleteFolder(local.id);
    assert.ok(result.success, result.error);
    for (const child of children) this.model.author(mac.name, child.id, "delete", child.fields, {});
    this.model.author(mac.name, id, "delete", row.fields, {});
  }

  async push(mac, fault) {
    this.mark(mac, "push " + (typeof fault === "function" ? "delay" : fault || ""));
    mac.fault = fault;
    try {
      return await mac.engine.pushOnce();
    } finally {
      mac.fault = null;
    }
  }
  async pull(mac) {
    this.mark(mac, "pull");
    const page = await mac.engine.pullOnce();
    assert.equal(page.status, "ok");
    const { cursor, chain } = mac.engine.status().binding;
    assert.equal(cursor, page.next_cursor);
    assert.equal(chain, page.next_chain);
    assert.ok(cursor <= page.last_seq);
    // Check each checkpoint, even if a later full pull could repair a skip.
    const covered = await this.pg.asOwner(
      "select id,seq::int from samma.items where library_id=$1 and seq <= $2",
      [this.library, cursor]
    );
    const shadow = mac.db.prepare("select seq from sync_shadow where item_id=?");
    const deferred = mac.db.prepare("select raw from sync_inbox where item_id=?");
    for (const item of covered.rows) {
      const applied = shadow.get(item.id)?.seq ?? 0;
      const saved = deferred.get(item.id);
      assert.ok(
        applied >= item.seq || (saved && JSON.parse(saved.raw).seq >= item.seq),
        `cursor ${cursor} skipped ${item.id} at ${item.seq}`
      );
    }
    return page;
  }
  async head() {
    return (
      await this.pg.asOwner(
        "select last_seq::int as seq,chain_head as chain from samma.libraries where library_id=$1",
        [this.library]
      )
    ).rows[0];
  }
  async serverRows() {
    return (
      await this.pg.asOwner(
        "select id,entity,deleted_at is not null as deleted,fields from samma.items where library_id=$1 order by id",
        [this.library]
      )
    ).rows;
  }
  async quiet() {
    for (let round = 0; round < 60; round++) {
      let idle = true;
      for (const mac of this.macs) {
        const push = await this.push(mac);
        assert.ok(["ok", "quiet"].includes(push.status), push.status);
        const pull = await this.pull(mac);
        assert.equal(pull.status, "ok");
        idle &&=
          push.status === "quiet" &&
          !pull.items.length &&
          !pull.more &&
          !mac.engine.status().dirty &&
          !mac.engine.status().pending;
      }
      if (idle) return;
    }
    assert.fail("did not reach global quiet within 60 rounds");
  }
  async verify() {
    await this.quiet();
    const rows = await this.serverRows();
    this.model.verify(rows);
    const head = await this.head();
    const remote = (
      await this.pg.asOwner(
        "select id,seq::int,lifecycle_rev::int,field_revs,fields,deleted_at is not null as deleted from samma.items where library_id=$1 order by id",
        [this.library]
      )
    ).rows;
    for (const mac of this.macs) {
      // Legacy-backed local soft tombstones survive cancellation of an
      // unpublished create. Prove the delete and absence of a wire create.
      const serverIds = new Set(rows.map((row) => row.id));
      const cancelled = this.rows(mac).filter(
        (row) => row.deleted && this.model.discarded(row.id, serverIds)
      );
      for (const row of cancelled)
        assert.ok(
          mac.db
            .prepare("SELECT 1 FROM sync_cancelled_creates WHERE entity=? AND item_id=?")
            .get(row.entity, row.id)
        );
      const cancelledIds = new Set(cancelled.map((row) => row.id));
      for (const { item_id } of mac.db.prepare("SELECT item_id FROM sync_cancelled_creates").all())
        if (this.model.discarded(item_id, serverIds)) cancelledIds.add(item_id);
      const purged = ["note", "folder"].flatMap((entity) =>
        mac.db
          .prepare(
            `SELECT m.item_id AS id FROM sync_membership m JOIN sync_shadow s USING(entity,item_id)
          WHERE m.library_id=? AND m.entity=? AND s.deleted=1 AND NOT EXISTS
          (SELECT 1 FROM ${entity}s r WHERE r.client_${entity}_id=m.item_id)`
          )
          .all(this.library, entity)
          .map(({ id }) => ({ id, entity, deleted: true, fields: {} }))
      );
      assert.deepEqual(
        [
          ...this.rows(mac).filter((row) => !cancelledIds.has(row.id)),
          ...purged.filter((row) => !mac.detached.has(row.id)),
        ].sort(byId),
        rows
          .filter((row) => !mac.detached.has(row.id))
          .map((row) => {
            const field = row.entity === "note" ? "folder_id" : "parent_id";
            const parent = row.fields[field];
            if (!parent) return row;
            const differentSpaces = mac.db
              .prepare(
                `SELECT 1 FROM ${row.entity}s r JOIN folders p
              ON p.client_folder_id=? WHERE r.client_${row.entity}_id=? AND p.space_id<>r.space_id`
              )
              .get(parent, row.id);
            if (!differentSpaces && !mac.detached.get(parent)?.localOnly) return row;
            const link = mac.db
              .prepare(
                "SELECT parent_id FROM sync_deferred_links WHERE entity=? AND item_id=? AND field=?"
              )
              .get(row.entity, row.id, field);
            assert.equal(link?.parent_id, parent, "lost deferred library placement");
            const fields = { ...row.fields };
            delete fields[field];
            return { ...row, fields };
          }),
        mac.name + " editor differs from server"
      );
      this.model.verifyPlacement(mac);
      const { binding, inbox } = mac.engine.status();
      assert.equal(inbox, 0);
      assert.equal(binding.cursor, head.seq);
      assert.equal(binding.chain, head.chain);
      assert.deepEqual(
        mac.db
          .prepare(
            "select item_id as id,seq,lifecycle_rev,field_revs,fields,deleted from sync_shadow order by item_id"
          )
          .all()
          .map((r) => ({
            ...r,
            deleted: !!r.deleted,
            field_revs: JSON.parse(r.field_revs),
            fields: JSON.parse(r.fields),
          })),
        remote,
        "cursor passed unseen data"
      );
      assert.deepEqual(
        mac.db
          .prepare("select item_id as id from sync_membership where library_id=? order by item_id")
          .all(this.library)
          .filter((row) => !cancelledIds.has(row.id)),
        rows
          .filter((row) => mac.detached.get(row.id)?.localOnly !== true)
          .map(({ id }) => ({ id })),
        "incomplete membership"
      );
    }
    return rows;
  }
}

// Reuse the disposable cluster across seeds in this test process. Every
// schedule still has its own library, credentials, connections and local files.
let cluster;
let cleanup;
test.after(async () => {
  if (cleanup) await cleanup();
});
function schedule(name, seed, run, { signedOut = false } = {}) {
  test(name, async (t) => {
    try {
      new (require("better-sqlite3"))(":memory:").close();
    } catch (error) {
      if (
        /NODE_MODULE_VERSION|Could not locate the bindings file|Cannot find module 'better-sqlite3'/.test(
          error.message
        )
      )
        return t.skip("native SQLite binding unavailable");
      throw error;
    }
    if (!cluster)
      cluster = startPgCluster({
        after: (fn) => {
          cleanup = fn;
        },
        skip: () => {},
      }).catch((error) => {
        if (["ECONNREFUSED", "ENOTFOUND", "EHOSTUNREACH"].includes(error.code)) return null;
        throw error;
      });
    const pg = await cluster;
    if (!pg) return t.skip("Postgres unavailable; check local binaries or SAMMA_SYNC_PG_URL");
    const s = new Simulation(t, pg, seed, name);
    try {
      await s.init();
      const a = await s.addMac("A", null, signedOut);
      const b = await s.addMac("B");
      await run(s, a, b);
      await s.verify();
    } catch (error) {
      t.diagnostic("SAMMA_SIM_SEED=" + seed + "\n" + s.trace.join("\n"));
      throw error;
    }
  });
}
module.exports = { schedule, Simulation, Reference };

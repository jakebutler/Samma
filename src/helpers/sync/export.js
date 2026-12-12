const fs = require("node:fs");
const path = require("node:path");
const { canonicalJson, sha256 } = require("./canonicalJson");
const { isUuid, uuidv5 } = require("./ids");
const { withOrigin, markDirty, addMembership, eligibleSpace } = require("./journal");
const { decodeFields, encodeFields, isBlob } = require("./blobs");
const { readInventory } = require("./inventory");
const { adapters } = require("./adapters");
const editions = adapters.transcript_edition;
const { entities } = require("./accountEntities");
const { payloads } = require("./payloads");
const FORMAT = "samma-sync-export";
function exportLibrary({ db: database, directory }) {
  const db = database.db || database;
  const binding = db.prepare("SELECT * FROM sync_binding").get();
  if (!binding) throw new Error("binding_required");
  if (fs.existsSync(directory) && fs.readdirSync(directory).length)
    throw new Error("export_directory_not_empty");
  const files = {};
  const transcripts = {};
  const items = new Map();
  const write = (name, bytes) => {
    const filename = path.join(directory, name);
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    fs.writeFileSync(filename, bytes, { mode: 0o600 });
    files[name] = { sha256: sha256(bytes), size: Buffer.byteLength(bytes) };
  };
  // Take one synchronous SQLite snapshot, including current unacknowledged edits.
  db.transaction(() => {
    editions.capturePending(db);
    for (const row of db.prepare("SELECT * FROM sync_shadow ORDER BY item_id").all())
      items.set(row.item_id, {
        id: row.item_id,
        entity: row.entity,
        seq: row.seq,
        lifecycle_rev: row.lifecycle_rev,
        deleted: !!row.deleted,
        ...(row.withdrawn && { withdrawn: true }),
        fields: JSON.parse(row.fields),
        field_revs: JSON.parse(row.field_revs),
        origin: JSON.parse(row.origin || "{}"),
      });
    for (const member of db
      .prepare("SELECT * FROM sync_membership WHERE library_id=? ORDER BY item_id")
      .all(binding.library_id)) {
      const adapter = adapters[member.entity];
      if (
        member.entity === "attachment" &&
        db
          .prepare("SELECT 1 FROM sync_dirty WHERE entity='attachment' AND item_id=? AND deleted")
          .get(member.item_id)
      ) {
        const old = items.get(member.item_id);
        if (old) items.set(member.item_id, { ...old, deleted: true, fields: {} });
        continue;
      }
      const local = adapter?.readRow(db, member.item_id);
      const dirtyDelete = db
        .prepare("SELECT 1 FROM sync_dirty WHERE entity=? AND item_id=? AND deleted")
        .get(member.entity, member.item_id);
      if (
        dirtyDelete &&
        (member.entity === "note" || entities[member.entity] || adapter?.immutable)
      ) {
        items.set(member.item_id, {
          ...items.get(member.item_id),
          id: member.item_id,
          entity: member.entity,
          deleted: true,
          fields: {},
        });
        continue;
      }
      if (
        !local ||
        local.id !== member.local_id ||
        !(adapter?.immutable
          ? editions.owned(db, local.note_id)
          : entities[member.entity]
            ? local.account_id === binding.account_id
            : eligibleSpace(db, binding, local.space_id))
      )
        continue;
      const item = items.get(member.item_id) || {
        id: member.item_id,
        entity: member.entity,
        seq: 0,
        lifecycle_rev: 0,
        field_revs: {},
      };
      item.deleted = !!local.deleted_at;
      const unknown = Object.fromEntries(
        Object.entries(item.fields || {}).filter(([key]) => !adapter.FIELDS.includes(key))
      );
      item.fields = item.deleted
        ? {}
        : { ...unknown, ...encodeFields(db, adapter.toFields(db, local)) };
      items.set(item.id, item);
    }
    for (const row of db.prepare("SELECT * FROM sync_inbox ORDER BY item_id").all())
      if (!items.has(row.item_id)) items.set(row.item_id, JSON.parse(row.raw));
    // A privacy revision takes effect locally before its receipt. Never
    // export the last live shadows of a withdrawn tree in that interval.
    const retired = new Set(
      db
        .prepare(
          `SELECT item_id FROM sync_dirty WHERE withdraw
          UNION SELECT item_id FROM sync_shadow WHERE entity='conversation' AND withdrawn
          UNION SELECT s.item_id FROM sync_shadow s JOIN sync_evicted e USING(entity,item_id)
            JOIN agent_conversations c ON c.client_conversation_id=s.item_id
            WHERE s.entity='conversation' AND c.device_only`
        )
        .all()
        .map((r) => r.item_id)
    );
    for (const id of retired) {
      const root = items.get(id);
      items.set(id, {
        ...root,
        id,
        entity: "conversation",
        deleted: true,
        withdrawn: true,
        fields: {},
        field_revs: {},
      });
      for (const child of items.values()) {
        if (child.entity === "conversation" && child.fields.fork_parent_id === id)
          retired.add(child.id);
        if (child.entity === "message" && child.fields.conversation_id === id)
          Object.assign(child, { deleted: true, withdrawn: true, fields: {}, field_revs: {} });
      }
    }
    // An old shadow or cached blob can outlive editor membership. Only
    // reachable bytes belong in this archive, including its readable copies.
    const hashes = new Set();
    for (const item of items.values()) {
      if (
        item.entity === "transcript_edition" &&
        !item.deleted &&
        !editions.owned(db, item.fields.note_id)
      ) {
        items.delete(item.id);
        continue;
      }
      if (item.entity === "note" && item.fields.transcript_edition && !editions.owned(db, item.id))
        delete item.fields.transcript_edition;
      for (const value of Object.values(item.fields)) if (isBlob(value)) hashes.add(value.$blob);
    }
    for (const item of [...items.values()].sort((a, b) => a.id.localeCompare(b.id))) {
      if (!isUuid(item.id)) throw new Error("invalid_export_item_id");
      write(`items/${item.id}.json`, canonicalJson(item));
      if (item.entity === "note" && !item.deleted) {
        try {
          const fields = decodeFields(db, item.fields);
          write(`bodies/${item.id}.md`, fields.body || "");
          const edition = items.get(fields.transcript_edition);
          if (edition?.entity === "transcript_edition" && edition.fields.note_id === item.id) {
            const name = `transcripts/${item.id}.json`;
            write(name, canonicalJson(decodeFields(db, edition.fields).blob));
            transcripts[item.id] = name;
          }
        } catch (error) {
          if (error.message !== "blob_missing") throw error;
        }
      }
    }
    for (const kind of payloads) {
      // Only reachable blobs belong in the archive, in its inventory and its files.
      const entries = kind
        .localEntries(db)
        .filter(({ key }) => kind.kind !== "blob" || hashes.has(key));
      for (const { key } of entries) {
        const bytes = kind.local({ db, key });
        if (bytes) write(kind.directory + "/" + key, bytes);
      }
      write(kind.directory + ".json", canonicalJson(entries));
    }
  })();
  const manifest = {
    format: FORMAT,
    version: 1,
    library_id: binding.library_id,
    epoch: binding.epoch,
    items: [...items.keys()].sort().map((id) => `items/${id}.json`),
    transcripts,
    files,
  };
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "manifest.json"), canonicalJson(manifest));
  return { directory, ...previewRestore({ directory }).counts };
}
function previewRestore({ directory }) {
  const manifest = JSON.parse(fs.readFileSync(path.join(directory, "manifest.json"), "utf8"));
  if (manifest.format !== FORMAT || manifest.version !== 1 || !Array.isArray(manifest.items))
    throw new Error("unsupported_export");
  const root = fs.realpathSync(directory);
  for (const [name, info] of Object.entries(manifest.files)) {
    const filename = path.resolve(root, name);
    if (!filename.startsWith(root + path.sep) || fs.realpathSync(filename) !== filename)
      throw new Error("invalid_export_path");
    const data = fs.readFileSync(filename);
    if (data.length !== info.size || sha256(data) !== info.sha256)
      throw new Error("export_hash_mismatch");
  }
  const items = manifest.items.map((name) => {
    if (!Object.hasOwn(manifest.files, name) || !/^items\/[0-9a-f-]+\.json$/.test(name))
      throw new Error("invalid_export_manifest");
    const item = JSON.parse(fs.readFileSync(path.join(root, name), "utf8"));
    if (!isUuid(item.id) || name !== `items/${item.id}.json`)
      throw new Error("invalid_export_item");
    return item;
  });
  const byId = new Map(items.map((item) => [item.id, item]));
  if (byId.size !== items.length) throw new Error("duplicate_export_item");
  for (const item of items) {
    if (item.deleted) continue;
    if (item.entity === "transcript_edition") {
      const { note_id, blob, parent_edition } = item.fields;
      const owner = byId.get(note_id);
      if (
        owner?.entity !== "note" ||
        owner.deleted ||
        !isBlob(blob) ||
        editions.editionId(manifest.library_id, note_id, blob.$blob) !== item.id ||
        manifest.files[`blobs/${blob.$blob}`]?.sha256 !== blob.$blob ||
        (parent_edition && byId.get(parent_edition)?.fields.note_id !== note_id)
      )
        throw new Error("invalid_export_edition");
    }
    if (item.entity === "note" && item.fields.transcript_edition) {
      const target = byId.get(item.fields.transcript_edition);
      if (
        target?.entity !== "transcript_edition" ||
        target.deleted ||
        target.fields.note_id !== item.id
      )
        throw new Error("invalid_export_edition");
    }
  }
  for (const [id, name] of Object.entries(manifest.transcripts || {})) {
    if (!isUuid(id) || name !== `transcripts/${id}.json` || !Object.hasOwn(manifest.files, name))
      throw new Error("invalid_export_transcript");
  }
  const inventories = {};
  for (const kind of payloads) {
    const name = kind.directory + ".json";
    const prefix = kind.directory + "/";
    const names = Object.keys(manifest.files).filter((file) => file.startsWith(prefix));
    // Original v1 exports wrote blobs directly, with no separate index.
    const entries = Object.hasOwn(manifest.files, name)
      ? JSON.parse(fs.readFileSync(path.join(root, name), "utf8"))
      : names.map((file) => ({
          key: file.slice(prefix.length),
          hash: manifest.files[file].sha256,
          size: manifest.files[file].size,
        }));
    if (!Array.isArray(entries)) throw new Error("invalid_export_inventory");
    const keys = new Set();
    for (const entry of entries) {
      const info = manifest.files[prefix + entry.key];
      if (
        !adapters.attachment.validHash(entry.key) ||
        entry.hash !== entry.key ||
        keys.has(entry.key) ||
        !Number.isSafeInteger(entry.size) ||
        entry.size < 0 ||
        (kind.kind === "attachment" && !adapters.attachment.validEntry(entry)) ||
        (info && (info.size !== entry.size || info.sha256 !== entry.hash))
      )
        throw new Error("invalid_export_inventory");
      keys.add(entry.key);
    }
    if (names.some((file) => !keys.has(file.slice(prefix.length))))
      throw new Error("invalid_export_inventory");
    inventories[kind.kind] = entries;
  }
  const counts = {
    items: items.length,
    notes: items.filter((x) => x.entity === "note" && !x.deleted).length,
    folders: items.filter((x) => x.entity === "folder" && !x.deleted).length,
    transcriptEditions: items.filter((x) => x.entity === "transcript_edition" && !x.deleted).length,
    ...Object.fromEntries(
      Object.entries(entities).map(([entity, spec]) => [
        spec.plural,
        items.filter((i) => i.entity === entity && !i.deleted).length,
      ])
    ),
    tombstones: items.filter((x) => x.deleted).length,
    blobs: Object.keys(manifest.files).filter((name) => name.startsWith("blobs/")).length,
  };
  if (inventories.attachment.length) {
    counts.attachments = inventories.attachment.length;
    counts.missingAttachments = inventories.attachment.filter(
      (entry) => !manifest.files["attachments/" + entry.key]
    ).length;
  }
  return { manifest, items, counts, inventories };
}
// Built-ins and folded lives are namespaced by the library. Translate the
// known chain (including its tombstones) when restoring into a new library.
function restoreItems(db, preview, binding) {
  const from = preview.manifest.library_id,
    to = binding.library_id;
  const items = new Map(preview.items.map((item) => [item.id, item]));
  const ids = new Map();
  if (from !== to)
    for (const item of items.values()) {
      const spec = entities[item.entity];
      if (item.entity === "transcript_edition" && !item.deleted) {
        const { note_id, blob } = item.fields;
        ids.set(item.id, editions.editionId(to, note_id, blob.$blob));
      }
      if (item.entity === "template") {
        const builtin = adapters.template.builtinForId(from, item.id);
        if (builtin) ids.set(item.id, uuidv5(to, "builtin:" + builtin.translationKey));
      }
      if (!spec?.key || item.deleted) continue;
      const value = decodeFields(db, item.fields)[spec.key];
      const name = spec.prefix + db.prepare("SELECT fold_key(?) AS key").get(value).key;
      let old = uuidv5(from, name),
        next = uuidv5(to, name);
      while (items.get(old)?.entity === item.entity) {
        ids.set(old, next);
        if (!items.get(old).deleted) break;
        old = uuidv5(from, "reentry:" + old);
        next = uuidv5(to, "reentry:" + next);
      }
    }
  return [...items.values()]
    .map((item) => {
      const fields = { ...item.fields };
      const link =
        item.entity === "note"
          ? "transcript_edition"
          : item.entity === "transcript_edition"
            ? "parent_edition"
            : null;
      if (link && ids.has(fields[link])) fields[link] = ids.get(fields[link]);
      return { ...item, fields, id: ids.get(item.id) ?? item.id };
    })
    .sort(
      (a, b) =>
        Number(b.entity === "transcript_edition") - Number(a.entity === "transcript_edition") ||
        a.id.localeCompare(b.id)
    );
}
function attachArchiveIdentity(db, binding, item) {
  db.prepare(
    `INSERT INTO sync_membership(entity,item_id,library_id,local_id)
    SELECT ?,?,?,-(coalesce(max(rowid),0)+1) FROM sync_membership`
  ).run(item.entity, item.id, binding.library_id);
  markDirty(db, item.entity, item.id, item.deleted);
}
async function restoreExport({
  db: database,
  transport,
  directory,
  now = () => new Date().toISOString(),
}) {
  const db = database.db || database;
  const preview = previewRestore({ directory });
  const binding = db.prepare("SELECT * FROM sync_binding").get();
  if (!binding || binding.state !== "active") throw new Error("active_binding_required");
  if (
    db.prepare("SELECT 1 FROM sync_membership LIMIT 1").get() ||
    db.prepare("SELECT 1 FROM sync_shadow LIMIT 1").get() ||
    db.prepare("SELECT 1 FROM sync_ops LIMIT 1").get()
  )
    throw new Error("restore_requires_empty_binding");
  if (!transport) throw new Error("restore_requires_inventory_check");
  const checkBinding = () => {
    const current = db.prepare("SELECT * FROM sync_binding").get();
    if (
      current?.state !== "active" ||
      current.generation !== binding.generation ||
      current.library_id !== binding.library_id
    )
      throw new Error("restore_requires_empty_binding");
  };
  const listed = await readInventory({ transport, epoch: binding.epoch, checkBinding });
  checkBinding();
  if (listed.status !== "ok" || listed.items.size)
    throw new Error("restore_requires_empty_library");
  withOrigin(db, "maintenance", () => {
    const current = db.prepare("SELECT * FROM sync_binding").get();
    if (
      current.library_id !== binding.library_id ||
      current.epoch !== binding.epoch ||
      current.generation !== binding.generation ||
      current.writer_id !== binding.writer_id ||
      current.state !== "active" ||
      db.prepare("SELECT 1 FROM sync_membership LIMIT 1").get() ||
      db.prepare("SELECT 1 FROM sync_shadow LIMIT 1").get()
    ) {
      throw new Error("restore_requires_empty_binding");
    }
    for (const kind of payloads) {
      for (const entry of preview.inventories[kind.kind]) {
        const name = kind.directory + "/" + entry.key;
        if (!Object.hasOwn(preview.manifest.files, name)) continue;
        kind.restore(
          { db, libraryId: binding.library_id, checkBinding },
          entry,
          fs.readFileSync(path.join(directory, name))
        );
      }
    }
    const queue = restoreItems(db, preview, binding);
    // A tombstone carries no parent fields. Use a content-free conversation
    // placeholder of the same disposition to retire the archived message ids.
    const deletedChats = queue.filter((item) => item.entity === "conversation" && item.deleted);
    let passes = queue.length + 1;
    while (queue.length && passes-- > 0) {
      let progress = false;
      for (let i = 0; i < queue.length;) {
        const item = queue[i];
        const adapter = adapters[item.entity];
        if (!adapter) {
          adapters.folder.inbox(db, item, "unknown_entity");
          queue.splice(i, 1);
          progress = true;
          continue;
        }
        if ((entities[item.entity] || adapter.immutable) && item.deleted) {
          attachArchiveIdentity(db, binding, item);
          db.prepare(
            "INSERT INTO sync_shadow(entity,item_id,deleted,withdrawn) VALUES (?,?,1,?)"
          ).run(item.entity, item.id, item.withdrawn ? 1 : 0);
          db.prepare(
            "UPDATE sync_dirty SET restore_tombstone=1,withdraw=? WHERE entity=? AND item_id=?"
          ).run(item.entity === "conversation" && item.withdrawn ? 1 : 0, item.entity, item.id);
          if (item.entity === "message") {
            const parent = deletedChats.find((chat) => !!chat.withdrawn === !!item.withdrawn);
            if (!parent) throw new Error("restore_parent_missing");
            db.prepare(
              "UPDATE sync_dirty SET generated_fields=? WHERE entity='message' AND item_id=?"
            ).run(
              JSON.stringify({
                conversation_id: parent.id,
                role: "user",
                turn_id: item.id,
                content: "",
              }),
              item.id
            );
          }
          queue.splice(i, 1);
          progress = true;
          continue;
        }
        if (item.entity === "attachment" && item.deleted) {
          // The server rejects a placeholder without a stored file. Retain
          // the tombstone locally without inventing or publishing bytes.
          adapter.applyItem({ db, binding, item, now });
          db.prepare(
            "INSERT INTO sync_shadow(entity,item_id,deleted) VALUES ('attachment',?,1)"
          ).run(item.id);
          queue.splice(i, 1);
          progress = true;
          continue;
        }
        const fields = item.deleted
          ? item.entity === "note"
            ? { title: "Deleted note", body: "" }
            : { name: `Deleted folder ${item.id}`, sort_order: 0 }
          : decodeFields(db, item.fields);
        const applied = adapter.applyItem({
          db: database,
          binding,
          wireFields: item.fields,
          item: { ...item, fields, deleted: false },
          now,
        });
        if (!applied.applied) {
          i++;
          continue;
        }
        if (item.entity === "attachment") {
          db.prepare(
            "UPDATE sync_attachments SET state='local',error='attachment_missing' WHERE hash=? AND local_path IS NULL"
          ).run(fields.hash);
        }
        const row = adapter.readRow(db, item.id);
        if (!row && adapter.key) {
          // A lower UUID already occupies the fold. Preserve this archive
          // item too, without manufacturing a duplicate editor row.
          attachArchiveIdentity(db, binding, item);
          db.prepare("UPDATE sync_dirty SET generated_fields=? WHERE entity=? AND item_id=?").run(
            JSON.stringify(fields),
            item.entity,
            item.id
          );
          queue.splice(i, 1);
          progress = true;
          continue;
        }
        addMembership(db, item.entity, row.id, item.id, binding.library_id);
        if (item.deleted) {
          // An explicit import restores the archived tombstone with a placeholder.
          db.prepare("INSERT INTO sync_shadow(entity,item_id,deleted) VALUES (?,?,1)").run(
            item.entity,
            item.id
          );
          adapter.applyItem({ db: database, binding, item, now });
        }
        const transcript = preview.manifest.transcripts?.[item.id];
        if (item.entity === "note" && transcript && !fields.transcript_edition) {
          // Older archives stored raw editor JSON, including Mac-local hints.
          const raw = fs.readFileSync(path.join(directory, transcript), "utf8");
          db.prepare("UPDATE notes SET transcript=? WHERE id=?").run(
            canonicalJson(editions.segmentsForSync(raw)),
            row.id
          );
          db.prepare(
            "UPDATE sync_membership SET transcript_dirty=1 WHERE entity='note' AND item_id=?"
          ).run(item.id);
        }
        markDirty(db, item.entity, item.id, item.deleted);
        if (item.deleted)
          db.prepare("UPDATE sync_dirty SET restore_tombstone=1 WHERE entity=? AND item_id=?").run(
            item.entity,
            item.id
          );
        queue.splice(i, 1);
        progress = true;
      }
      if (!progress) throw new Error("restore_parent_missing");
    }
    adapters.folder.resolveDeferred(database, binding);
    editions.capturePending(db);
  });
  return { status: "ok", ...preview.counts };
}
module.exports = { exportLibrary, previewRestore, restoreExport, FORMAT };

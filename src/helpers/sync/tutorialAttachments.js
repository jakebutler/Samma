const { imageRefs, parseRef } = require("../tutorialPackages");

// Keep the note item UUID through hard deletes and re-enrolment. The note
// journal can be acknowledged while an earlier batch is still in flight.
function observeTutorials(db) {
  db.exec(`
    CREATE TEMP TABLE IF NOT EXISTS sync_tutorial_changes (item_id TEXT PRIMARY KEY);
    CREATE TEMP TRIGGER IF NOT EXISTS sync_tutorial_publish AFTER INSERT ON tutorial_publications
    BEGIN
      INSERT INTO sync_tutorial_changes
        SELECT client_note_id FROM notes WHERE id=NEW.note_id AND client_note_id IS NOT NULL
        ON CONFLICT(item_id) DO NOTHING;
    END;
    CREATE TEMP TRIGGER IF NOT EXISTS sync_tutorial_delete BEFORE DELETE ON notes
    WHEN OLD.note_type='tutorial' AND OLD.client_note_id IS NOT NULL AND sync_origin()='user'
    BEGIN INSERT INTO sync_tutorial_changes VALUES(OLD.client_note_id) ON CONFLICT(item_id) DO NOTHING; END;
  `);
  for (const event of ["INSERT", "UPDATE"])
    db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS sync_tutorial_dirty_${event} AFTER ${event} ON sync_dirty
      WHEN NEW.entity='note' AND sync_origin()<>'remote' AND EXISTS
        (SELECT 1 FROM notes WHERE client_note_id=NEW.item_id AND note_type='tutorial')
      BEGIN INSERT INTO sync_tutorial_changes VALUES(NEW.item_id) ON CONFLICT(item_id) DO NOTHING; END`);

  // Recover outstanding writes after a restart, including a deleted note
  // whose publication receipt has already been cleaned up.
  db.exec(`INSERT OR IGNORE INTO sync_tutorial_changes
    SELECT d.item_id FROM sync_dirty d LEFT JOIN notes n ON n.client_note_id=d.item_id
    LEFT JOIN sync_shadow s USING(entity,item_id)
    WHERE d.entity='note' AND (n.note_type='tutorial' OR json_extract(s.fields,'$.note_type')='tutorial')`);
}

function createTutorialAttachments({
  database,
  attachments,
  getTutorialAssets,
  cacheDir,
  current,
}) {
  const db = database.db;
  const member = db.prepare(`
    SELECT n.*, m.item_id, d.deleted AS deleting,
      coalesce(s.seq>0 AND NOT s.deleted AND d.item_id IS NULL AND i.item_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM sync_ops o,json_each(o.items) j WHERE o.state<>'done'
          AND json_extract(j.value,'$.id')=m.item_id),0) AS saved
    FROM sync_membership m JOIN sync_binding b USING(library_id)
    LEFT JOIN sync_dirty d USING(entity,item_id)
    LEFT JOIN sync_shadow s USING(entity,item_id)
    LEFT JOIN sync_inbox i USING(entity,item_id)
    LEFT JOIN notes n ON n.id=m.local_id AND n.client_note_id=m.item_id
    LEFT JOIN spaces p ON p.id=n.space_id
    WHERE m.entity='note' AND m.item_id=? AND b.state='active' AND b.account_id IS ?
      AND (d.deleted OR (p.kind='private' AND p.deleted_at IS NULL AND p.account_id IS b.account_id
        AND (n.account_id IS NULL OR n.account_id IS b.account_id) AND n.note_type='tutorial'))`);
  const lookup = (id) => member.get(id, database.activeAccountId);
  function context(binding, transport) {
    function checkBinding() {
      const b = current();
      if (
        b?.state !== "active" ||
        b.account_id !== database.activeAccountId ||
        [
          "library_id",
          "instance_id",
          "device_id",
          "epoch",
          "writer_id",
          "generation",
          "account_id",
        ].some((key) => b[key] !== binding[key])
      )
        throw Object.assign(new Error("binding_changed"), { code: "binding_changed" });
    }
    checkBinding();
    return { db, transport, epoch: binding.epoch, cacheDir, checkBinding };
  }
  async function read(binding, transport, note, ref) {
    const ctx = context(binding, transport);
    const noteId = note.client_note_id;
    const live = () => {
      const row = lookup(noteId);
      return row?.id === note.id && !row.deleted_at && !row.deleting;
    };
    if (!live()) throw new Error("not_found");
    const bytes = await attachments.readAttachment({ ...ctx, noteId, ref });
    ctx.checkBinding();
    if (!live()) throw new Error("not_found");
    return bytes;
  }

  async function record(ctx, note, online) {
    const noteId = note.item_id;
    const images = [];
    if (!note.deleting && !note.deleted_at) {
      const assets = getTutorialAssets(note);
      for (const { ref, bytes } of assets) images.push({ ref, bytes, mime: "image/png" });

      // An edit on a second Mac has no local publication. Keep the surviving
      // references from that note's own manifest, never another package.
      const remote = db
        .prepare(
          `SELECT json_extract(fields,'$.ref') AS ref FROM sync_shadow
        WHERE entity='attachment' AND deleted=0 AND json_extract(fields,'$.note')=?`
        )
        .all(noteId);
      if (remote.length) {
        const refs = new Set(
          imageRefs(note.enhanced_content || note.content || "").filter(parseRef)
        );
        const kept = remote.filter(({ ref }) => refs.has(ref));
        if (!images.length && kept.length === remote.length) return;
        for (const { ref } of kept) {
          if (images.some((image) => image.ref === ref)) continue;
          if (!online) return false;
          const bytes = await attachments.readAttachment({ ...ctx, noteId, ref });
          ctx.checkBinding();
          if (!bytes) return false; // Never replace the set with a partial inventory.
          images.push({ ref, bytes, mime: "image/png" });
        }
        const latest = lookup(noteId);
        if (
          !latest ||
          latest.deleting ||
          latest.deleted_at ||
          latest.content !== note.content ||
          latest.enhanced_content !== note.enhanced_content
        )
          return false;
      }
    }
    ctx.checkBinding();
    attachments.recordNoteAttachments(db, { noteId, attachments: images, cacheDir });
  }

  async function beforePush(ctx, online = true) {
    if (!JSON.parse(current().backend).tutorialBackfilled) {
      db.exec(`INSERT OR IGNORE INTO sync_tutorial_changes
        SELECT n.client_note_id FROM notes n JOIN tutorial_publications p ON p.note_id=n.id
        WHERE n.note_type='tutorial' AND n.client_note_id IS NOT NULL`);
    }
    for (const { item_id: id } of db.prepare("SELECT * FROM sync_tutorial_changes").all()) {
      ctx.checkBinding();
      const note = lookup(id);
      if (note && (await record(ctx, note, online)) === false) continue;
      db.prepare("DELETE FROM sync_tutorial_changes WHERE item_id=?").run(id);
    }
    ctx.checkBinding();
    db.prepare(
      `UPDATE sync_binding SET backend=json_set(backend,'$.tutorialBackfilled',1)
      WHERE json_extract(backend,'$.tutorialBackfilled') IS NULL`
    ).run();
  }

  async function upload(ctx) {
    // Quota holds the image independently of the note text.
    ctx.checkBinding();
    const result = await attachments.uploadPending(ctx);
    ctx.checkBinding();
    if (["network", "refused_device", "paused", "upgrade_needed"].includes(result.status))
      throw Object.assign(new Error(), { code: result.status });
  }

  async function afterPull(ctx) {
    ctx.checkBinding();
    await attachments.downloadPending({ ...ctx, maxBytes: 8 * 1024 * 1024 });
    ctx.checkBinding();
    const now = Date.now();
    if (
      db
        .prepare(
          `UPDATE sync_binding SET backend=json_set(backend,'$.attachmentGcAt',?)
      WHERE coalesce(json_extract(backend,'$.attachmentGcAt'),0)<=?`
        )
        .run(now, now - 86400000).changes
    )
      await attachments.collectGarbage(ctx);
    ctx.checkBinding();
  }

  function status() {
    const { pendingUpload, missing, quota } = attachments.attachmentStatus(db);
    const code = String(quota?.code);
    const hold = ["rate_limited", "429", "storage_429"].includes(code)
      ? "rate_limited"
      : ["too_large", "413", "storage_413"].includes(code)
        ? "too_large"
        : "library_full";
    function rows(items) {
      return items.flatMap(({ noteId, count, originDevice }) => {
        const note = lookup(noteId);
        if (!note || note.deleting || note.deleted_at) return [];
        return [{ noteId, count, originDevice, title: note.title, textSynced: !!note.saved }];
      });
    }
    return {
      pendingUpload: rows(pendingUpload),
      missing: rows(missing.filter((row) => row.error)),
      quota: quota ? { code: hold } : null,
    };
  }
  return { context, beforePush, upload, afterPull, read, status };
}
module.exports = { createTutorialAttachments, observeTutorials };

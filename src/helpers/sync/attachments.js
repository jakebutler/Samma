const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { sha256 } = require("./canonicalJson");
const { isUuid } = require("./ids");
const adapter = require("./adapters/attachment");
const { rawDb } = require("./adapters/folder");
const ATTACHMENTS_SCHEMA_VERSION = 12;
const TUS_CHUNK = 6 * 1048576;
const QUOTA = ["library_full", "413", "429"];
const directories = new WeakMap();

function setAttachmentDirectory(database, directory) {
  if (directory) directories.set(rawDb(database), path.resolve(directory));
}
function context(options) {
  const db = rawDb(options.db);
  const bound = () => db.prepare("SELECT * FROM sync_binding").get();
  const binding = bound();
  const epoch = options.epoch ?? binding?.epoch;
  function checkBinding() {
    options.checkBinding?.();
    const current = bound();
    if (
      !current ||
      current.state !== "active" ||
      current.generation !== binding?.generation ||
      current.library_id !== binding.library_id ||
      current.epoch !== epoch
    )
      throw Object.assign(new Error("binding_changed"), { code: "binding_changed" });
  }
  checkBinding();
  setAttachmentDirectory(
    db,
    options.cacheDir || options.directory || options.attachmentDir || options.attachmentDirectory
  );
  return { db, epoch, transport: options.transport, libraryId: binding.library_id, checkBinding };
}
function filename(db, libraryId, hash) {
  if (!isUuid(libraryId) || !adapter.validHash(hash)) throw new Error("invalid_attachment_path");
  const base = directories.get(db) || path.join(path.dirname(db.name), "sync-attachments");
  return path.join(base, libraryId, hash);
}
function cacheBytes(ctx, entry, bytes, state) {
  const { db, libraryId, checkBinding } = ctx;
  checkBinding();
  if (!adapter.validEntry(entry) || bytes.length !== entry.size || sha256(bytes) !== entry.hash)
    throw new Error("attachment_hash_mismatch");
  const target = filename(db, libraryId, entry.hash);
  const temp = target + "." + randomUUID() + ".tmp";
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(temp, bytes, { mode: 0o600, flag: "wx" });
    fs.renameSync(temp, target);
  } finally {
    fs.rmSync(temp, { force: true });
  }
  db.prepare(
    `INSERT INTO sync_attachments(hash,size,mime,local_path,state) VALUES(?,?,?,?,?)
    ON CONFLICT(hash) DO UPDATE SET local_path=excluded.local_path,updated_at=CURRENT_TIMESTAMP,
    state=CASE WHEN excluded.state='local' AND state IN ('stored','downloaded','uploading') THEN state ELSE excluded.state END,
    error=CASE WHEN excluded.state='local' AND error IN ('library_full','413','429') THEN error END`
  ).run(entry.hash, entry.size, entry.mime, target, state);
}
function localAttachment({ db: database, key }) {
  const db = rawDb(database);
  const row = db
    .prepare("SELECT a.*,b.library_id FROM sync_attachments a,sync_binding b WHERE a.hash=?")
    .get(key);
  if (!row?.local_path) return null;
  const target = filename(db, row.library_id, key);
  try {
    const stat = fs.lstatSync(target);
    if (!stat.isFile() || stat.size !== row.size || !adapter.validEntry(row)) return null;
    const bytes = fs.readFileSync(target);
    return sha256(bytes) === key ? bytes : null;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}
function recordNoteAttachments(database, options) {
  const db = rawDb(database);
  return db.transaction(() => {
    const note = adapter.ownedNote(db, options.noteId);
    if (!note || note.deleted_at) return;
    const ctx = context({ ...options, db });
    const refs = new Set();
    const entries = options.attachments.map(({ ref, mime, path: source, bytes }) => {
      if (refs.has(ref)) throw new Error("duplicate_attachment_ref");
      refs.add(ref);
      if (bytes == null && fs.statSync(source).size > adapter.MAX_SIZE)
        throw new Error("invalid_attachment_size");
      const data = bytes == null ? fs.readFileSync(source) : Buffer.from(bytes);
      const entry = { ref, mime, hash: sha256(data), size: data.length };
      adapter.validate({ ...entry, note: note.client_note_id, origin_device: note.device_id });
      if (!localAttachment({ db, key: entry.hash })) cacheBytes(ctx, entry, data, "local");
      return entry;
    });
    adapter.record(db, note, entries);
  })();
}

// Used by the engine (SQLite checkpoints) and by moves (no editor or push).
// HEAD is authoritative when a PATCH committed but its reply was lost.
async function uploadBytes({
  transport,
  epoch,
  libraryId,
  entry,
  bytes,
  checkBinding = () => {},
  checkpoint = () => {},
}) {
  const { hash, size, mime } = entry;
  if (!adapter.validEntry(entry) || bytes.length !== size || sha256(bytes) !== hash)
    return { status: "attachment_hash_mismatch" };
  checkBinding();
  const reserved = await transport.attachmentReserve({ epoch, hash, size, mime });
  checkBinding();
  if (reserved.status !== "ok" || reserved.state === "stored") return reserved;
  if (reserved.state !== "reserved") throw new Error("invalid_attachment_reservation");
  let url = entry.upload_url;
  let offset = 0;
  if (url) {
    const head = await transport.headAttachmentUpload({ url });
    checkBinding();
    if (head.status === "not_found") url = null;
    else if (head.status !== "ok") return head;
    else offset = head.offset;
  }
  if (!url) {
    const created = await transport.createAttachmentUpload({ libraryId, hash, size, mime });
    checkBinding();
    if (created.status === "already_exists") offset = size;
    else if (created.status !== "ok") return created;
    else url = created.url;
  }
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > size || (!url && offset < size))
    throw new Error("invalid_upload_offset");
  checkpoint(url, offset);
  while (offset < size) {
    const chunk = bytes.subarray(offset, offset + TUS_CHUNK);
    const reply = await transport.patchAttachmentUpload({ url, offset, bytes: chunk });
    checkBinding();
    if (reply.status === "already_exists") break;
    if (reply.status !== "ok") return reply;
    if (reply.offset !== offset + chunk.length) throw new Error("invalid_upload_offset");
    offset = reply.offset;
    checkpoint(url, offset);
  }
  const stored = await transport.attachmentStored({ epoch, hash });
  checkBinding();
  if (stored.status === "ok" && stored.state !== "stored")
    throw new Error("invalid_attachment_confirmation");
  return stored;
}
function quotaCode(code) {
  return QUOTA.includes(String(code)) ? String(code) : null;
}
// A hold pauses one file, not forever: a rate limit clears after a minute and
// a full library or an oversized body is tried again hourly (GC or a raised
// limit may have made room). A failed retry records the error again.
const HOLD_MS = { 429: 60000, 413: 3600000, library_full: 3600000 };
function held(entry, now = Date.now()) {
  const code = quotaCode(entry?.error);
  if (!code) return null;
  const at = Date.parse(String(entry.updated_at || "").replace(" ", "T") + "Z");
  return Number.isFinite(at) && now - at >= HOLD_MS[code] ? null : code;
}
function recordError(ctx, hash, error) {
  ctx.checkBinding();
  ctx.db
    .prepare("UPDATE sync_attachments SET error=?,updated_at=CURRENT_TIMESTAMP WHERE hash=?")
    .run(error, hash);
}
const live = `FROM sync_note_attachments a JOIN notes n ON n.client_note_id=a.note_id
  JOIN sync_attachments t ON t.hash=a.hash
  JOIN sync_binding b JOIN sync_membership m ON m.entity='note' AND m.local_id=n.id AND m.item_id=a.note_id AND m.library_id=b.library_id
  JOIN spaces p ON p.id=n.space_id AND p.account_id IS b.account_id AND p.kind='private' AND p.deleted_at IS NULL
  WHERE b.state='active' AND (n.account_id IS NULL OR n.account_id IS b.account_id) AND n.deleted_at IS NULL`;
async function uploadPending(options) {
  const ctx = context(options);
  const { db, checkBinding } = ctx;
  let uploaded = 0;
  const hashes =
    options.hashes ||
    db
      .prepare("SELECT DISTINCT a.hash " + live + " AND t.state IN ('local','uploading')")
      .all()
      .map((row) => row.hash);
  for (const hash of new Set(hashes)) {
    checkBinding();
    const entry = db.prepare("SELECT * FROM sync_attachments WHERE hash=?").get(hash);
    if (["stored", "downloaded"].includes(entry?.state)) continue;
    if (held(entry)) return { status: entry.error, hash, uploaded };
    const bytes = localAttachment({ db, key: hash });
    let result;
    try {
      result = !bytes
        ? { status: "attachment_missing" }
        : await uploadBytes({
            ...ctx,
            entry,
            bytes,
            checkpoint(url, offset) {
              checkBinding();
              db.prepare(
                `UPDATE sync_attachments SET state='uploading',upload_url=?,upload_offset=?,updated_at=CURRENT_TIMESTAMP WHERE hash=?`
              ).run(url ?? null, offset, hash);
            },
          });
    } catch (error) {
      checkBinding();
      if (!quotaCode(error.code)) throw error;
      result = { status: String(error.code) };
    }
    checkBinding();
    if (result.status !== "ok") {
      recordError(ctx, hash, result.status);
      return { ...result, hash, uploaded };
    }
    db.prepare(
      `UPDATE sync_attachments SET state='stored',upload_url=NULL,upload_offset=0,error=NULL,updated_at=CURRENT_TIMESTAMP WHERE hash=?`
    ).run(hash);
    uploaded += bytes.length;
  }
  return { status: "ok", uploaded };
}

async function download(ctx, entry) {
  const { hash, size } = entry;
  if (!adapter.validEntry(entry)) throw new Error("invalid_attachment_fields");
  if (held(entry)) return { status: entry.error };
  let reply;
  try {
    ctx.checkBinding();
    reply = await ctx.transport.getAttachment({ libraryId: ctx.libraryId, hash, size });
  } catch (error) {
    ctx.checkBinding();
    if (!quotaCode(error.code)) {
      recordError(ctx, hash, "download_failed");
      throw error;
    }
    reply = { status: String(error.code) };
  }
  ctx.checkBinding();
  if (reply.status === "ok") {
    if (reply.bytes.length !== size) reply = { status: "attachment_size_mismatch" };
    else if (sha256(reply.bytes) !== hash) reply = { status: "attachment_hash_mismatch" };
  }
  if (reply.status !== "ok") {
    recordError(ctx, hash, reply.status);
    return reply;
  }
  cacheBytes(ctx, entry, reply.bytes, "downloaded");
  return reply;
}
async function readAttachment(options) {
  const db = rawDb(options.db);
  const note = adapter.ownedNote(db, options.noteId);
  if (!note || note.deleted_at) return null;
  const lookup = () =>
    db
      .prepare("SELECT t.* " + live + " AND a.note_id=? AND a.ref=?")
      .get(note.client_note_id, options.ref);
  const entry = lookup();
  if (!entry) return null;
  const ctx = context(options);
  const cached = localAttachment({ db, key: entry.hash });
  if (cached || !ctx.transport || ["local", "uploading"].includes(entry.state)) return cached;
  const result = await download(ctx, entry);
  ctx.checkBinding();
  return lookup()?.hash === entry.hash ? (result.bytes ?? null) : null;
}
async function downloadPending(options) {
  const ctx = context(options);
  const maxBytes = options.maxBytes ?? 8 * 1048576;
  let downloaded = 0,
    more = false;
  const entries = ctx.db
    .prepare("SELECT DISTINCT t.* " + live + " AND t.state='missing' ORDER BY t.updated_at,t.hash")
    .all();
  for (const entry of entries) {
    if (held(entry)) continue;
    if (downloaded + entry.size > maxBytes) {
      more = true;
      continue;
    }
    const reply = await download(ctx, entry);
    ctx.checkBinding();
    if (reply.status !== "ok") return { status: reply.status, downloaded, more: true };
    downloaded += entry.size;
  }
  return { status: "ok", downloaded, more };
}
function attachmentStatus(database) {
  const db = rawDb(database);
  const result = { pendingUpload: [], missing: [], quota: null };
  for (const row of db
    .prepare(
      `SELECT a.note_id AS noteId, a.origin_device AS originDevice,
      t.error, t.state IN ('local','uploading') AS pending,count(*) AS count ${live}
      AND (t.state IN ('local','uploading') OR t.error IS NOT NULL)
      GROUP BY a.note_id,a.origin_device,pending,t.error ORDER BY a.note_id`
    )
    .all()) {
    const { pending, error, ...group } = row;
    if (quotaCode(error)) result.quota = { code: error };
    if (pending) {
      const same = result.pendingUpload.find(
        (item) => item.noteId === group.noteId && item.originDevice === group.originDevice
      );
      if (same) same.count += group.count;
      else result.pendingUpload.push(group);
    } else result.missing.push({ ...group, error });
  }
  return result;
}

// The server checks its current live items again at Storage DELETE. The Mac
// must also protect edits it hasn't sent yet, even an older frozen generation.
function locallyReferenced(db, hash) {
  return !!db
    .prepare(
      `SELECT 1 FROM sync_note_attachments WHERE hash=?
    UNION ALL SELECT 1 FROM sync_shadow WHERE entity='attachment' AND deleted=0 AND json_extract(fields,'$.hash')=?
    UNION ALL SELECT 1 FROM sync_inbox WHERE entity='attachment' AND json_extract(raw,'$.fields.hash')=?
    UNION ALL SELECT 1 FROM sync_ops o,json_each(o.items) i WHERE o.state<>'done'
      AND json_extract(i.value,'$.entity')='attachment' AND json_extract(i.value,'$.local.hash')=? LIMIT 1`
    )
    .get(hash, hash, hash, hash);
}
async function removeObjects({ db, transport, epoch, libraryId, checkBinding }, page) {
  checkBinding();
  if (page.status !== "ok") return page;
  let deleted = 0;
  for (const hash of page.deletable) {
    if (!adapter.validHash(hash)) throw new Error("invalid_attachment_path");
    checkBinding();
    if (db && locallyReferenced(db, hash)) continue;
    const removed = await transport.deleteAttachment({ libraryId, hash });
    checkBinding();
    if (!["ok", "not_found"].includes(removed.status)) return { ...removed, deleted };
    if (db && locallyReferenced(db, hash)) continue;
    const forgotten = await transport.attachmentForget({ epoch, hash });
    checkBinding();
    if (forgotten.status !== "ok") return { ...forgotten, deleted };
    if (db) {
      // A user can add this hash during the forget RPC. Keep the new
      // manifest and bytes, but require a fresh reservation before push.
      if (locallyReferenced(db, hash))
        db.prepare(
          "UPDATE sync_attachments SET state='local',upload_url=NULL,upload_offset=0 WHERE hash=?"
        ).run(hash);
      else db.prepare("DELETE FROM sync_attachments WHERE hash=?").run(hash);
    }
    deleted++;
  }
  return { status: "ok", deleted };
}
async function collectGarbage(options) {
  const ctx = context(options);
  const { transport, epoch, checkBinding, libraryId } = ctx;
  const hello = await transport.hello(epoch, {});
  checkBinding();
  if (hello.status !== "ok") return hello;
  if (hello.library_id !== libraryId) return { status: "identity_mismatch" };
  if (hello.state !== "active") return { status: "ok", deleted: 0 };
  return removeObjects(
    ctx,
    await transport.attachmentGc({ epoch, graceSeconds: options.graceSeconds })
  );
}
async function purgeMovedAttachments({ transport, epoch, checkBinding = () => {} }) {
  const hello = await transport.hello(epoch, {});
  checkBinding();
  if (hello.status !== "ok") return hello;
  if (hello.state !== "moved") return { status: "not_moved" };
  const page = await transport.attachmentPurgeMoved({ epoch });
  return removeObjects({ transport, epoch, checkBinding, libraryId: hello.library_id }, page);
}

module.exports = {
  ATTACHMENTS_SCHEMA_VERSION,
  recordNoteAttachments,
  readAttachment,
  uploadPending,
  downloadPending,
  collectGarbage,
  purgeMovedAttachments,
  attachmentStatus,
  setAttachmentDirectory,
  localAttachment,
  uploadBytes,
  cacheBytes,
  TUS_CHUNK,
  HOLD_MS,
};

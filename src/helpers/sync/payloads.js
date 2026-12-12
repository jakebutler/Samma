// Payload kinds for offline export/restore and library moves. key is relative
// to a library. list yields metadata only, read and write verify content.
// Only movable kinds need a separate copy outside the server's move digest.
const { hashJson, sha256 } = require("./canonicalJson");
const { validEntry, validHash } = require("./adapters/attachment");
const { rawDb } = require("./adapters/folder");
const { uploadBytes, localAttachment, cacheBytes } = require("./attachments");
const { isBlob, writeBlob, CHUNK_SIZE, MAX_BLOB_SIZE } = require("./blobs");

function ok(result) {
  if (result.status !== "ok")
    throw Object.assign(new Error(result.status), { code: result.status });
  return result;
}
function verify(entry, bytes) {
  if (
    !validHash(entry.key) ||
    entry.hash !== entry.key ||
    bytes.length !== entry.size ||
    sha256(bytes) !== entry.hash
  )
    throw new Error("payload_hash_mismatch");
  return bytes;
}
function payloadDigest(entries) {
  const rows = [...entries].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return {
    digest: hashJson(rows.map(({ key, size, hash }) => [key, size, hash])),
    allStored: rows.every((row) => row.state === "stored"),
    count: rows.length,
  };
}
function kind(spec) {
  return {
    ...spec,
    async digest(options) {
      const entries = [];
      for await (const entry of spec.list(options)) entries.push(entry);
      return payloadDigest(entries);
    },
  };
}
async function library({ transport, epoch, libraryId, checkBinding }) {
  if (libraryId) return libraryId;
  const hello = ok(await transport.hello(epoch, {}));
  checkBinding?.();
  if (hello.epoch !== epoch) throw new Error("stale_epoch");
  return hello.library_id;
}
const attachment = kind({
  kind: "attachment",
  movable: true,
  directory: "attachments",
  async *list({ transport, epoch, limit = 1000, checkBinding }) {
    let afterHash = null;
    do {
      const page = ok(await transport.attachmentInventory({ epoch, afterHash, limit }));
      checkBinding?.();
      let previous = afterHash;
      for (const entry of page.items) {
        if (
          !validEntry(entry) ||
          !["reserved", "stored"].includes(entry.state) ||
          (previous && entry.hash <= previous)
        )
          throw new Error("invalid_attachment_inventory");
        previous = entry.hash;
        yield {
          key: entry.hash,
          hash: entry.hash,
          size: entry.size,
          mime: entry.mime,
          state: entry.state,
        };
      }
      afterHash = page.next_after_hash;
      if (afterHash != null && (afterHash !== previous || !page.items.length))
        throw new Error("invalid_inventory_cursor");
    } while (afterHash);
  },
  async read(options) {
    const { transport, key, entry, checkBinding } = options;
    if (!validHash(key)) throw new Error("invalid_attachment_path");
    const libraryId = await library(options);
    checkBinding?.();
    const { bytes } = ok(
      await transport.getAttachment({ libraryId, hash: key, size: entry?.size })
    );
    checkBinding?.();
    return verify({ key, hash: key, size: entry?.size ?? bytes.length }, bytes);
  },
  async write(options) {
    const { transport, epoch, entry, bytes, checkBinding } = options;
    verify(entry, bytes);
    const libraryId = await library(options);
    checkBinding?.();
    const { hash, size, mime } = entry;
    return ok(
      await uploadBytes({
        transport,
        epoch,
        libraryId,
        entry: { hash, size, mime },
        bytes,
        checkBinding,
      })
    );
  },
  local: localAttachment,
  localEntries(db) {
    return db
      .prepare(
        `SELECT DISTINCT a.hash AS key,a.hash,a.size,a.mime FROM sync_note_attachments a
      JOIN sync_membership m ON m.entity='note' AND m.local_id=a.note_id AND m.item_id=a.note
      JOIN sync_binding b USING(library_id)
      JOIN notes n ON n.id=a.note_id AND n.client_note_id=a.note
      JOIN spaces p ON p.id=n.space_id AND p.account_id IS b.account_id
      WHERE p.kind='private' AND p.deleted_at IS NULL AND n.deleted_at IS NULL ORDER BY a.hash`
      )
      .all();
  },
  restore(ctx, entry, bytes) {
    cacheBytes(ctx, entry, verify(entry, bytes), "local");
  },
});

const blob = kind({
  kind: "blob",
  movable: false,
  directory: "blobs",
  // §5 has no standalone blob inventory. Enumerate the live references on
  // the wire, including fields of entities this version doesn't understand.
  async *list({ transport, epoch, checkBinding }) {
    let cursor = 0;
    const seen = new Set();
    for (;;) {
      const page = ok(await transport.pull({ epoch, cursor }));
      checkBinding?.();
      for (const item of page.items)
        for (const value of Object.values(item.fields)) {
          if (!isBlob(value) || seen.has(value.$blob)) continue;
          if (!validHash(value.$blob) || value.size > MAX_BLOB_SIZE)
            throw new Error("invalid_blob_reference");
          seen.add(value.$blob);
          yield { key: value.$blob, hash: value.$blob, size: value.size, state: "stored" };
        }
      if (!page.more) return;
      if (!(page.next_cursor > cursor)) throw new Error("invalid_pull_cursor");
      cursor = page.next_cursor;
    }
  },
  async read({ transport, epoch, key, checkBinding }) {
    if (!validHash(key)) throw new Error("invalid_blob_reference");
    const chunks = [];
    let size;
    do {
      const page = ok(
        await transport.getBlob({ epoch, hash: key, fromChunk: chunks.length, maxChunks: 1 })
      );
      checkBinding?.();
      size ??= page.size;
      const chunk = page.chunks[0];
      if (
        !Number.isSafeInteger(size) ||
        size < 0 ||
        size > MAX_BLOB_SIZE ||
        size !== page.size ||
        chunk?.n !== chunks.length
      )
        throw new Error("invalid_blob_chunk");
      const bytes = Buffer.from(chunk.data, "base64");
      if (bytes.length !== Math.min(CHUNK_SIZE, size - chunks.length * CHUNK_SIZE))
        throw new Error("invalid_blob_chunk");
      chunks.push(bytes);
    } while (chunks.length * CHUNK_SIZE < size);
    return verify({ key, hash: key, size }, Buffer.concat(chunks));
  },
  async write({ transport, epoch, entry, bytes, checkBinding }) {
    verify(entry, bytes);
    return ok(await writeBlob({ transport, epoch, blob: { ...entry, data: bytes }, checkBinding }));
  },
  local({ db, key }) {
    const row = rawDb(db).prepare("SELECT data,size FROM sync_blobs WHERE hash=?").get(key);
    return row?.data ? verify({ key, hash: key, size: row.size }, row.data) : null;
  },
  localEntries(db) {
    return db.prepare("SELECT hash AS key,hash,size FROM sync_blobs ORDER BY hash").all();
  },
  restore({ db, checkBinding }, entry, bytes) {
    checkBinding();
    db.prepare(
      "INSERT OR REPLACE INTO sync_blobs(hash,state,size,data) VALUES (?,'local',?,?)"
    ).run(entry.hash, entry.size, verify(entry, bytes));
  },
});

const payloads = [blob, attachment];
module.exports = { payloads, registry: payloads, blob, attachment, payloadDigest };

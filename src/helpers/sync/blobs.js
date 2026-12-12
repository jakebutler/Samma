const { canonicalJson, sha256, postgresJsonText } = require("./canonicalJson");
const CHUNK_SIZE = 1048576;
const FIELD_LIMIT = 65536;
const MAX_BLOB_SIZE = 50 * 1048576;
function isBlob(value) {
  return (
    value &&
    typeof value === "object" &&
    typeof value.$blob === "string" &&
    Number.isSafeInteger(value.size) &&
    value.size >= 0
  );
}
function storeBlob(db, bytes, hash = sha256(bytes)) {
  if (bytes.length > MAX_BLOB_SIZE) throw new Error("blob_too_large");
  db.prepare(
    `INSERT INTO sync_blobs(hash,state,size,data) VALUES (?,'local',?,?)
     ON CONFLICT(hash) DO UPDATE SET data=excluded.data,size=excluded.size`
  ).run(hash, bytes.length, bytes);
  return { $blob: hash, size: bytes.length };
}
function encodeFields(database, fields) {
  const db = database.db || database;
  const encoded = {};
  for (const [key, value] of Object.entries(fields)) {
    const bytes = Buffer.from(canonicalJson(value));
    if (Buffer.byteLength(postgresJsonText(value)) <= FIELD_LIMIT) encoded[key] = value;
    else encoded[key] = storeBlob(db, bytes);
  }
  return encoded;
}
function decodeFields(database, fields) {
  const db = database.db || database;
  const decoded = {};
  for (const [key, value] of Object.entries(fields)) {
    if (!isBlob(value)) {
      decoded[key] = value;
      continue;
    }
    const blob = db.prepare("SELECT * FROM sync_blobs WHERE hash=?").get(value.$blob);
    if (!blob?.data) throw new Error("blob_missing");
    if (blob.size !== value.size || sha256(blob.data) !== value.$blob)
      throw new Error("blob_hash_mismatch");
    decoded[key] = JSON.parse(blob.data.toString("utf8"));
  }
  return decoded;
}
function rememberMissing(database, fields) {
  const db = database.db || database;
  for (const value of Object.values(fields))
    if (isBlob(value)) {
      db.prepare("INSERT OR IGNORE INTO sync_blobs(hash,state,size) VALUES (?,'missing',?)").run(
        value.$blob,
        value.size
      );
    }
}
async function writeBlob({ transport, epoch, blob, checkBinding = () => {} }) {
  const chunkCount = Math.ceil(blob.size / CHUNK_SIZE);
  // Re-send even previously uploaded blobs: a server restore may have lost them.
  for (let n = 0; n < chunkCount; n++) {
    const response = await transport.putBlobChunks({
      epoch,
      hash: blob.hash,
      size: blob.size,
      chunkCount,
      chunks: [
        { n, data: blob.data.subarray(n * CHUNK_SIZE, (n + 1) * CHUNK_SIZE).toString("base64") },
      ],
    });
    checkBinding();
    if (response.status !== "ok") return response;
    if (n === chunkCount - 1 && !response.complete)
      throw Object.assign(new Error("blob_upload_incomplete"), { blobHash: blob.hash });
  }
  return { status: "ok" };
}
async function uploadFields({ db: database, transport, epoch, items, checkBinding }) {
  const db = database.db || database;
  const refs = new Map();
  for (const item of items)
    for (const value of Object.values(item.set || {}))
      if (isBlob(value)) refs.set(value.$blob, value);
  for (const ref of refs.values()) {
    const blob = db.prepare("SELECT * FROM sync_blobs WHERE hash=?").get(ref.$blob);
    if (!blob?.data || sha256(blob.data) !== ref.$blob)
      throw Object.assign(new Error("blob_missing"), { blobHash: ref.$blob });
    const result = await writeBlob({ transport, epoch, blob, checkBinding });
    checkBinding();
    if (result.status !== "ok") return result;
    db.transaction(() => {
      checkBinding();
      db.prepare("UPDATE sync_blobs SET state='remote' WHERE hash=?").run(blob.hash);
    })();
  }
  return { status: "ok" };
}
async function fetchMissing({
  db: database,
  transport,
  epoch,
  maxBytes = 4 * CHUNK_SIZE,
  checkBinding,
}) {
  const db = database.db || database;
  let downloaded = 0;
  for (const blob of db
    .prepare("SELECT * FROM sync_blobs WHERE data IS NULL ORDER BY hash")
    .all()) {
    if (blob.size > MAX_BLOB_SIZE || !/^[0-9a-f]{64}$/.test(blob.hash))
      throw new Error("invalid_blob_reference");
    const count = Math.ceil(blob.size / CHUNK_SIZE);
    for (let n = 0; n < count; n++) {
      if (db.prepare("SELECT 1 FROM sync_blob_chunks WHERE hash=? AND n=?").get(blob.hash, n))
        continue;
      const expectedSize = Math.min(CHUNK_SIZE, blob.size - n * CHUNK_SIZE);
      if (downloaded + expectedSize > maxBytes) return { status: "ok", downloaded, more: true };
      const response = await transport.getBlob({
        epoch,
        hash: blob.hash,
        fromChunk: n,
        maxChunks: 1,
      });
      checkBinding();
      if (response.status !== "ok") return { ...response, downloaded };
      const chunk = response.chunks?.find((chunk) => chunk.n === n);
      const bytes = chunk && Buffer.from(chunk.data, "base64");
      if (
        !chunk ||
        response.size !== blob.size ||
        response.chunk_count !== count ||
        bytes.length !== expectedSize
      )
        throw new Error("invalid_blob_chunk");
      db.transaction(() => {
        checkBinding();
        db.prepare("INSERT OR REPLACE INTO sync_blob_chunks(hash,n,data) VALUES (?,?,?)").run(
          blob.hash,
          n,
          bytes
        );
      })();
      downloaded += bytes.length;
    }
    const bytes = Buffer.concat(
      db
        .prepare("SELECT data FROM sync_blob_chunks WHERE hash=? ORDER BY n")
        .all(blob.hash)
        .map((r) => r.data)
    );
    if (bytes.length !== blob.size || sha256(bytes) !== blob.hash) {
      db.prepare("DELETE FROM sync_blob_chunks WHERE hash=?").run(blob.hash);
      throw new Error("blob_hash_mismatch");
    }
    JSON.parse(bytes.toString("utf8"));
    db.transaction(() => {
      checkBinding();
      db.prepare("UPDATE sync_blobs SET data=?,state='remote' WHERE hash=?").run(bytes, blob.hash);
      db.prepare("DELETE FROM sync_blob_chunks WHERE hash=?").run(blob.hash);
    })();
  }
  return { status: "ok", downloaded, more: false };
}
module.exports = {
  CHUNK_SIZE,
  FIELD_LIMIT,
  MAX_BLOB_SIZE,
  isBlob,
  storeBlob,
  encodeFields,
  decodeFields,
  rememberMissing,
  uploadFields,
  writeBlob,
  fetchMissing,
};

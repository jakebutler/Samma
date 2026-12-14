const { canonicalJson, sha256 } = require("./canonicalJson");

// Forgetting a person must not leave a voice embedding recoverable from the
// local sync log. History is kept for the chain, so the biometric is redacted
// in place. Pending creates of that person's samples are dropped before send.
function tableExists(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}
function parseJson(text, fallback) {
  if (text == null) return fallback;
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}
function redactEmbedding(fields) {
  if (!fields || typeof fields !== "object" || Array.isArray(fields)) return false;
  if (!Object.hasOwn(fields, "embedding") || fields.embedding == null) return false;
  fields.embedding = null;
  return true;
}
function claim(ids, itemId, personId, expected) {
  if (itemId && personId === expected) ids.add(itemId);
}
function sampleIdsForPerson(db, personId) {
  const ids = new Set();
  if (tableExists(db, "voice_samples")) {
    for (const row of db.prepare("SELECT id FROM voice_samples WHERE person_id=?").all(personId))
      ids.add(row.id);
  }
  if (tableExists(db, "sync_shadow")) {
    for (const row of db
      .prepare("SELECT item_id, fields FROM sync_shadow WHERE entity='voice_sample'")
      .all()) {
      claim(ids, row.item_id, parseJson(row.fields, {}).person_id, personId);
    }
  }
  if (tableExists(db, "sync_history")) {
    for (const row of db.prepare("SELECT item_id, snapshot FROM sync_history").all()) {
      const snapshot = parseJson(row.snapshot, null);
      if (snapshot?.entity === "voice_sample")
        claim(ids, row.item_id, snapshot.fields?.person_id, personId);
    }
  }
  if (tableExists(db, "sync_ops")) {
    for (const row of db.prepare("SELECT request_bytes, items FROM sync_ops").all()) {
      for (const request of parseJson(row.request_bytes, [])) {
        if (request?.entity === "voice_sample")
          claim(ids, request.id, request.set?.person_id, personId);
      }
      for (const meta of parseJson(row.items, [])) {
        if (meta?.entity !== "voice_sample") continue;
        claim(ids, meta.id, meta.local?.person_id, personId);
        claim(ids, meta.id, meta.base?.fields?.person_id, personId);
      }
    }
  }
  return ids;
}
function scrubSamples(db, ids) {
  if (ids.size === 0) return;
  if (tableExists(db, "sync_history")) {
    const update = db.prepare("UPDATE sync_history SET snapshot=? WHERE seq=?");
    for (const row of db.prepare("SELECT seq, item_id, snapshot FROM sync_history").all()) {
      const snapshot = parseJson(row.snapshot, null);
      if (!snapshot || snapshot.entity !== "voice_sample" || !ids.has(row.item_id)) continue;
      if (!redactEmbedding(snapshot.fields)) continue;
      update.run(JSON.stringify(snapshot), row.seq);
    }
  }
  if (!tableExists(db, "sync_ops")) return;
  const update = db.prepare(
    "UPDATE sync_ops SET request_bytes=?, request_hash=?, items=? WHERE writer_id=? AND batch_no=?"
  );
  const remove = db.prepare("DELETE FROM sync_ops WHERE writer_id=? AND batch_no=?");
  for (const row of db
    .prepare("SELECT writer_id, batch_no, state, request_bytes, items FROM sync_ops")
    .all()) {
    const requests = parseJson(row.request_bytes, []);
    const metas = parseJson(row.items, []);
    const kept = [];
    const keptMeta = [];
    let changed = false;
    // A sent request is already in flight. Its bytes and hash must stay
    // identical so the receipt can be replayed. Redact it after the
    // acknowledgement, once the row is no longer ambiguous.
    if (row.state === "sent") continue;
    requests.forEach((request, index) => {
      const meta = metas[index];
      const hit = request?.entity === "voice_sample" && ids.has(request.id);
      // A frozen create has not been sent. Drop it so the embedding cannot leave.
      if (hit && request.op === "create" && row.state === "frozen") {
        changed = true;
        return;
      }
      if (hit && redactEmbedding(request.set)) changed = true;
      if (hit && meta) {
        if (redactEmbedding(meta.local)) changed = true;
        if (redactEmbedding(meta.base?.fields)) changed = true;
      }
      kept.push(request);
      if (meta) keptMeta.push(meta);
    });
    if (!changed) continue;
    if (row.state === "frozen" && kept.length === 0) {
      remove.run(row.writer_id, row.batch_no);
      continue;
    }
    const bytes = canonicalJson(kept);
    update.run(bytes, sha256(bytes), JSON.stringify(keptMeta), row.writer_id, row.batch_no);
  }
}
function scrubForgottenVoice(database, personId) {
  const db = database.db || database;
  if (!personId || (!tableExists(db, "sync_history") && !tableExists(db, "sync_ops"))) return;
  scrubSamples(db, sampleIdsForPerson(db, personId));
}

module.exports = { scrubForgottenVoice, redactEmbedding };

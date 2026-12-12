const { sha256 } = require("./canonicalJson");
const { contentHash } = require("./inventory");
const { encodeFields } = require("./blobs");

// Keep wire snapshots (large fields stay blob references). A matching hash
// chain proves every change through that checkpoint belongs to both histories.
function rememberSnapshot(db, item, chain) {
  if (!chain) {
    const previous =
      item.seq === 1
        ? ""
        : db.prepare("SELECT chain FROM sync_history WHERE seq=?").get(item.seq - 1)?.chain;
    if (previous != null) chain = sha256(`${previous}:${item.seq}:${item.id}:${contentHash(item)}`);
  }
  db.prepare(
    `INSERT INTO sync_history(seq,item_id,snapshot,chain) VALUES (?,?,?,?)
    ON CONFLICT(seq) DO UPDATE SET snapshot=excluded.snapshot,item_id=excluded.item_id,
    chain=coalesce(excluded.chain,sync_history.chain)`
  ).run(
    item.seq,
    item.id,
    JSON.stringify({
      entity: item.entity,
      fields: item.fields,
      deleted: item.deleted,
      ...(item.withdrawn && { withdrawn: true }),
      seq: item.seq,
    }),
    chain ?? null
  );
}

// Older phase-0 databases retained the frozen request and its receipt, even
// before they kept pull checkpoints. Reconstruct complete acknowledged writes.
// A reconstructed chain still has to pass hello before it can establish a base.
function seedHistory(db) {
  const binding = db.prepare("SELECT cursor,chain FROM sync_binding").get();
  if (!binding) return;
  const next = db.prepare(
    "SELECT rowid,items,request_bytes,outcome FROM sync_ops WHERE state='done' AND rowid>? ORDER BY rowid LIMIT 1"
  );
  let rowid = 0;
  for (let op; (op = next.get(rowid));) {
    rowid = op.rowid;
    const receipt = JSON.parse(op.outcome || "{}");
    if (receipt.status !== "ok") continue;
    const meta = JSON.parse(op.items);
    const requests = JSON.parse(op.request_bytes);
    for (const [i, result] of receipt.results.entries()) {
      const { base } = meta[i],
        request = requests[i];
      if (
        request.op === "withdraw" ||
        result.outcome !== "applied" ||
        result.prior_seq !== base.seq ||
        base.lifecycle_rev > base.seq ||
        Object.values(base.field_revs).some((rev) => rev > base.seq)
      )
        continue;
      const fields = encodeFields(db, base.fields);
      if (base.seq)
        rememberSnapshot(db, { ...base, id: request.id, entity: request.entity, fields });
      const deleted = request.op === "delete";
      const after = deleted ? {} : { ...fields, ...request.set, ...result.fields };
      for (const key of request.clear) delete after[key];
      rememberSnapshot(db, {
        id: request.id,
        entity: request.entity,
        fields: after,
        deleted,
        seq: result.seq,
      });
    }
  }
  // Older receipts can span earlier recoveries. Rebuild their proof chain
  // once, in sequence order, from the final candidate at each position.
  db.prepare("UPDATE sync_history SET chain=NULL").run();
  for (const row of db
    .prepare("SELECT * FROM sync_shadow WHERE seq>0 AND seq<=? ORDER BY seq")
    .all(binding.cursor)) {
    if (
      row.lifecycle_rev > row.seq ||
      Object.values(JSON.parse(row.field_revs)).some((rev) => rev > row.seq)
    )
      continue;
    rememberSnapshot(
      db,
      { ...row, id: row.item_id, fields: JSON.parse(row.fields), deleted: !!row.deleted },
      null
    );
  }
  let seq = 1,
    previous = "";
  const lookup = db.prepare("SELECT item_id,snapshot FROM sync_history WHERE seq=?");
  const certify = db.prepare("UPDATE sync_history SET chain=? WHERE seq=?");
  for (let row; (row = lookup.get(seq)); seq++) {
    const snapshot = JSON.parse(row.snapshot);
    previous = sha256(`${previous}:${seq}:${row.item_id}:${contentHash(snapshot)}`);
    certify.run(previous, seq);
  }
  db.prepare("DELETE FROM sync_history WHERE seq>=?").run(seq);
}

module.exports = { rememberSnapshot, seedHistory };

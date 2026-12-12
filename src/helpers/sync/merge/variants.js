const { uuidv5 } = require("../ids");
const { withOrigin, markDirty } = require("../journal");
const { hashJson } = require("../canonicalJson");
function variantId({
  libraryId,
  itemId,
  writerId,
  batchNo,
  recovered = false,
  serverSeq,
  pullSeq,
  fields,
}) {
  let identity = `${writerId}:${batchNo}`;
  if (serverSeq != null) identity = `seq:${serverSeq}`;
  else if (pullSeq != null) identity = `seq:${pullSeq}:${hashJson(fields)}`;
  return uuidv5(libraryId, `${recovered ? "recovered" : "variant"}:${itemId}:${identity}`);
}
function createVariant({
  db,
  binding,
  itemId,
  entity,
  fields,
  writerId,
  batchNo,
  recovered = false,
  serverSeq,
  pullSeq,
  now,
}) {
  const id = variantId({
    libraryId: binding.library_id,
    itemId,
    writerId,
    batchNo,
    recovered,
    serverSeq,
    pullSeq,
    fields,
  });
  const adapter = require(`../adapters/${entity}`);
  return withOrigin(db, "merge", () => {
    if (!adapter.readRow(db, id)) {
      const copy = { ...fields };
      if (entity === "note" && copy.transcript_edition)
        copy.transcript_edition = require("../adapters/transcriptEdition").copyPointer(
          db.db || db,
          binding,
          itemId,
          id,
          copy.transcript_edition
        );
      if (entity === "note")
        copy.title = `${recovered ? "Recovered: " : "Variant: "}${copy.title || "Untitled Note"}`;
      if (entity === "folder")
        copy.name = `${recovered ? "Recovered: " : "Variant: "}${copy.name || "Folder"}`;
      const result = adapter.applyItem({
        db,
        binding,
        item: { id, entity, fields: copy, deleted: false },
        now,
      });
      if (!result.applied) throw new Error("variant_parent_missing");
      markDirty(db, entity, id);
      const sqlite = db.db || db;
      // This is the shared creation base, including adapter defaults. Keep it
      // with the pending edit so a clone or restart can distinguish later typing.
      const generated = adapter.toFields(db, adapter.readRow(db, id));
      sqlite
        .prepare("UPDATE sync_dirty SET generated_fields=? WHERE entity=? AND item_id=?")
        .run(JSON.stringify(generated), entity, id);
    }
    return id;
  });
}
module.exports = { variantId, createVariant };

const { sha256, postgresJsonText } = require("./canonicalJson");
// Phase 0 keeps tombstones forever. Absence can only mean a server regression;
// it is never permission to remove an acknowledged local row.
async function readInventory({ transport, epoch, limit = 1000, checkBinding }) {
  let afterId = null;
  let asOf = null;
  const items = new Map();
  do {
    const page = await transport.inventory({ epoch, afterId, limit });
    checkBinding?.();
    if (page.status !== "ok") return page;
    if (asOf == null) asOf = page.last_seq;
    for (const item of page.items) {
      if (items.has(item.id) || (afterId && item.id <= afterId))
        throw new Error("invalid_inventory_page");
      items.set(item.id, item);
    }
    if (page.next_after_id && (!page.items.length || page.next_after_id <= (afterId || "")))
      throw new Error("invalid_inventory_cursor");
    afterId = page.next_after_id;
  } while (afterId);
  return { status: "ok", asOf, items };
}
async function readAllItems({ transport, epoch, maxItems = 500, maxBytes = 4000000 }) {
  const items = new Map();
  let cursor = 0;
  let chain = "";
  let more;
  do {
    const page = await transport.pull({ epoch, cursor, maxItems, maxBytes });
    if (page.status !== "ok") return page;
    if (page.next_cursor < cursor || (page.more && page.next_cursor === cursor))
      throw new Error("invalid_pull_cursor");
    for (const item of page.items) items.set(item.id, item);
    cursor = page.next_cursor;
    chain = page.next_chain;
    more = page.more;
  } while (more);
  return { status: "ok", items, cursor, chain };
}
function missingAcknowledged(database, inventory) {
  const db = database.db || database;
  return db
    .prepare("SELECT * FROM sync_shadow")
    .all()
    .filter((row) => !inventory.items.has(row.item_id));
}
function contentHash(item) {
  return sha256(
    // Withdrawn items are deleted for good, so the flag stays out of the hash.
    postgresJsonText({ entity: item.entity, deleted: !!item.deleted, fields: item.fields })
  );
}
module.exports = { readInventory, readAllItems, missingAcknowledged, contentHash };

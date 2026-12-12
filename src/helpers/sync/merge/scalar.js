const { canonicalJson } = require("../canonicalJson");
const equal = (a, b) => canonicalJson(a) === canonicalJson(b);
function mergeScalar({ base, local, remote, remoteRevised = false }) {
  if (equal(local, base)) return { value: remote, conflict: false };
  if ((!remoteRevised && equal(remote, base)) || equal(local, remote))
    return { value: local, conflict: false };
  return { value: remote, conflict: true, losing: local };
}
function recordDecision({
  db,
  id,
  itemId,
  field,
  base,
  local,
  remote,
  now,
  kind = "scalar_conflict",
}) {
  (db.db || db)
    .prepare(
      `INSERT OR IGNORE INTO sync_decisions(id,kind,item_id,detail,created_at) VALUES (?,?,?,?,?)`
    )
    .run(
      id,
      kind,
      itemId,
      JSON.stringify({ field, base: base ?? null, local: local ?? null, remote: remote ?? null }),
      now()
    );
}
module.exports = { mergeScalar, recordDecision, equal };

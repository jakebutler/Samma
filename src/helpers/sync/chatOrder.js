const { randomUUID } = require("node:crypto");

function nextMessage(role, previous) {
  const client_message_id = randomUUID();
  return {
    client_message_id,
    turn_client_id: role === "user" ? client_message_id : (previous?.turn_client_id ?? null),
    predecessor_client_id: previous?.client_message_id ?? null,
  };
}

// Walk each branch completely before its next sibling. A missing predecessor
// can arrive on a later page. Until then its children are temporary roots.
function orderedMessages(rows) {
  if (!rows.length || !rows[0].client_message_id) return rows;
  const byId = new Map(rows.map((row) => [row.client_message_id, row]));
  const children = new Map();
  for (const row of rows) {
    const parent = byId.has(row.predecessor_client_id) ? row.predecessor_client_id : null;
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(row);
  }
  const compare = (a, b) =>
    a.created_at !== b.created_at
      ? String(a.created_at) < String(b.created_at)
        ? -1
        : 1
      : a.client_message_id < b.client_message_id
        ? -1
        : 1;
  const ordered = [];
  const stack = (children.get(null) || []).sort(compare).reverse();
  while (stack.length) {
    const row = stack.pop();
    ordered.push(row);
    byId.delete(row.client_message_id);
    const next = children.get(row.client_message_id);
    if (next) {
      next.sort(compare);
      for (let i = next.length - 1; i >= 0; i--) stack.push(next[i]);
    }
  }
  // Even a malformed cycle must not hide text or hang the editor.
  return ordered.concat([...byId.values()].sort(compare));
}
module.exports = { nextMessage, orderedMessages };

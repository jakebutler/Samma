const { entities, chatRows } = require("../chatEntities");
const { chatMetadata, withoutImages } = require("../chatMetadata");
const { addMembership, detachLocal, withOrigin } = require("../journal");
const { inbox } = require("./folder");
const { isUuid } = require("../ids");

function readRow(db, entity, id) {
  return db
    .prepare(
      `SELECT r.* FROM (${chatRows(entity)}) r JOIN sync_membership m
    ON m.entity=? AND r.id=m.local_id AND r.${entities[entity].column}=m.item_id
    WHERE m.item_id=?`
    )
    .get(entity, id);
}

function toFields(db, entity, row) {
  const fields = {};
  for (const [field, column] of Object.entries(entities[entity].fields)) {
    let value = field === "metadata" ? chatMetadata(row[column]) : withoutImages(row[column]);
    if (field === "conversation_id") value = row.client_conversation_id;
    if (field === "source_note_id") {
      value =
        db.prepare("SELECT client_note_id FROM notes WHERE id=?").get(row.note_id)
          ?.client_note_id ??
        db
          .prepare(
            "SELECT parent_id FROM sync_deferred_links WHERE entity='conversation' AND item_id=?"
          )
          .get(row.client_conversation_id)?.parent_id;
    }
    if (value != null) fields[field] = value;
  }
  return fields;
}

// A message tombstone carries no parent. Recover the relationship from the
// editor (or the last wire snapshot for a locally deleted message).
function conversationId(db, item) {
  if (item.entity === "conversation") return item.id;
  if (item.entity !== "message") return;
  return (
    item.fields?.conversation_id ??
    db
      .prepare(
        `SELECT c.client_conversation_id AS id FROM agent_conversations c
      JOIN agent_messages r ON r.conversation_id=c.id WHERE r.client_message_id=?`
      )
      .get(item.id)?.id ??
    db
      .prepare(
        "SELECT json_extract(fields,'$.conversation_id') AS id FROM sync_shadow WHERE entity='message' AND item_id=?"
      )
      .get(item.id)?.id
  );
}

function removeChat(db, item) {
  const id = conversationId(db, item);
  // A parent may already have been kept device-only earlier on this very
  // page. The fork still needs to process its own withdrawal independently.
  const chat =
    id &&
    db
      .prepare(
        `SELECT c.id FROM agent_conversations c
    JOIN sync_membership m ON m.entity='conversation' AND m.local_id=c.id AND m.item_id=c.client_conversation_id
    JOIN sync_binding b USING(library_id) WHERE m.item_id=? AND c.account_id IS b.account_id
    AND c.device_only=0`
      )
      .get(id);
  if (chat) {
    const family = `(entity='conversation' AND item_id=@id) OR (entity='message' AND
      item_id IN (SELECT client_message_id FROM agent_messages WHERE conversation_id=@localId))`;
    const params = { id, localId: chat.id };
    // Inspect the whole conversation before removing even its first message.
    // Dirty rows survive freezing until the corresponding receipt is applied.
    const keep =
      item.withdrawn && db.prepare(`SELECT 1 FROM sync_dirty WHERE ${family}`).get(params);
    if (keep || item.entity === "conversation") {
      db.prepare(
        `INSERT OR REPLACE INTO sync_evicted(entity,item_id,action)
        SELECT entity,item_id,'detach' FROM sync_membership WHERE ${family}`
      ).run(params);
      if (keep) {
        // Detach before setting the flag: this is already a remote withdrawal.
        db.prepare("UPDATE agent_conversations SET device_only=1 WHERE id=?").run(chat.id);
      } else {
        db.prepare("DELETE FROM agent_messages WHERE conversation_id=?").run(chat.id);
        db.prepare("DELETE FROM agent_conversations WHERE id=?").run(chat.id);
      }
      return;
    }
    db.prepare("DELETE FROM agent_messages WHERE conversation_id=? AND client_message_id=?").run(
      chat.id,
      item.id
    );
  }
  detachLocal(db, item.entity, item.id);
}

function applyChat({ db: database, binding, item, now }) {
  const db = database.db || database;
  const { entity, id, fields } = item;
  const spec = entities[entity];
  return withOrigin(db, "remote", () => {
    const row = readRow(db, entity, id);
    if (row && row.account_id !== binding.account_id) throw new Error("outside_bound_account");
    if (item.deleted) removeChat(db, item);
    else {
      if (!row && db.prepare(`SELECT 1 FROM ${spec.table} WHERE ${spec.column}=?`).get(id))
        throw new Error("local_identity_collision");
      const data = { created_at: fields.created_at ?? now() };
      if (entity === "conversation") {
        if (
          typeof fields.title !== "string" ||
          (fields.fork_parent_id != null && !isUuid(fields.fork_parent_id)) ||
          (fields.source_note_id != null && !isUuid(fields.source_note_id))
        )
          throw new Error("invalid_conversation_fields");
        const parent = fields.fork_parent_id && readRow(db, entity, fields.fork_parent_id);
        // The source is opaque. Never bind it to another account's note, or
        // turn an incoming reference into an introduction to Private content.
        const note =
          fields.source_note_id &&
          db
            .prepare(
              `SELECT n.id FROM notes n
          JOIN spaces s ON s.id=n.space_id WHERE n.client_note_id=? AND n.account_id IS ?
          AND s.kind<>'private' AND n.deleted_at IS NULL`
            )
            .get(fields.source_note_id, binding.account_id);
        Object.assign(data, {
          title: withoutImages(fields.title),
          archived_at: fields.archived_at ?? null,
          note_id: note?.id ?? null,
          parent_conversation_id: parent?.id ?? null,
          parent_client_conversation_id: fields.fork_parent_id ?? null,
          fork_message_count: fields.fork_message_count ?? null,
          fork_context: withoutImages(fields.fork_context) ?? null,
          updated_at: now(),
          account_id: binding.account_id,
        });
        db.prepare("DELETE FROM sync_deferred_links WHERE entity='conversation' AND item_id=?").run(
          id
        );
        if (fields.source_note_id && !note)
          db.prepare(
            "INSERT INTO sync_deferred_links VALUES ('conversation',?,'source_note_id',?)"
          ).run(id, fields.source_note_id);
      } else {
        if (
          !isUuid(fields.conversation_id) ||
          typeof fields.content !== "string" ||
          !["user", "assistant", "system"].includes(fields.role) ||
          (fields.turn_id != null && !isUuid(fields.turn_id)) ||
          (fields.predecessor_id != null && !isUuid(fields.predecessor_id))
        )
          throw new Error("invalid_message_fields");
        const parent = readRow(db, "conversation", fields.conversation_id);
        if (!parent || parent.account_id !== binding.account_id) {
          inbox(db, item, "conversation_missing", [fields.conversation_id]);
          return { applied: false };
        }
        if (row && row.conversation_id !== parent.id) throw new Error("conversation_immutable");
        const metadata = chatMetadata(fields.metadata);
        Object.assign(data, {
          conversation_id: parent.id,
          role: fields.role,
          content: withoutImages(fields.content),
          metadata: metadata ? JSON.stringify(metadata) : null,
          turn_client_id: fields.turn_id ?? null,
          predecessor_client_id: fields.predecessor_id ?? null,
        });
        db.prepare("UPDATE agent_conversations SET updated_at=? WHERE id=?").run(now(), parent.id);
      }
      let localId = row?.id;
      if (row) {
        db.prepare(
          `UPDATE ${spec.table} SET ${Object.keys(data).map((key) => key + "=?")} WHERE id=?`
        ).run(...Object.values(data), row.id);
      } else {
        data[spec.column] = id;
        localId = db
          .prepare(
            `INSERT INTO ${spec.table} (${Object.keys(data)}) VALUES (${Object.keys(data).map(() => "?")})`
          )
          .run(...Object.values(data)).lastInsertRowid;
      }
      addMembership(db, entity, localId, id, binding.library_id);
      if (entity === "conversation")
        db.prepare(
          `UPDATE agent_conversations SET parent_conversation_id=? WHERE parent_client_conversation_id=?
          AND account_id IS ? AND device_only=0 AND parent_conversation_id IS NULL`
        ).run(localId, id, binding.account_id);
    }
    db.prepare("DELETE FROM sync_inbox WHERE item_id=?").run(id);
    return { applied: true };
  });
}

module.exports = Object.fromEntries(
  Object.entries(entities).map(([entity, spec]) => [
    entity,
    {
      ...spec,
      FIELDS: Object.keys(spec.fields),
      readRow: (db, id) => readRow(db.db || db, entity, id),
      toFields: (db, row) => toFields(db.db || db, entity, row),
      applyItem: applyChat,
      conversationId,
    },
  ])
);

const entities = {
  conversation: {
    table: "agent_conversations",
    column: "client_conversation_id",
    plural: "conversations",
    fields: {
      title: "title",
      archived_at: "archived_at",
      source_note_id: "note_id",
      fork_parent_id: "parent_client_conversation_id",
      fork_message_count: "fork_message_count",
      fork_context: "fork_context",
      created_at: "created_at",
    },
  },
  message: {
    table: "agent_messages",
    column: "client_message_id",
    plural: "messages",
    fields: {
      conversation_id: "conversation_id",
      role: "role",
      content: "content",
      metadata: "metadata",
      turn_id: "turn_client_id",
      predecessor_id: "predecessor_client_id",
      created_at: "created_at",
    },
  },
};

// Check provenance here too: SQLite does not guarantee the order of two
// AFTER INSERT triggers, including private_conversation_after_insert.
const eligible = `c.device_only=0 AND c.deleted_at IS NULL AND c.space_id IS NULL AND c.folder_id IS NULL
  AND NOT EXISTS (SELECT 1 FROM notes n JOIN spaces p ON p.id=n.space_id
    WHERE n.id=c.note_id AND p.kind='private')
  AND NOT EXISTS (SELECT 1 FROM agent_conversations parent
    WHERE parent.client_conversation_id=c.parent_client_conversation_id
      AND (parent.device_only OR parent.space_id IS NOT NULL OR parent.folder_id IS NOT NULL
        OR parent.account_id IS NOT c.account_id))`;
function chatRows(entity) {
  return entity === "conversation"
    ? `SELECT c.* FROM agent_conversations c WHERE ${eligible}`
    : `SELECT r.*,c.account_id,c.client_conversation_id FROM agent_messages r
       JOIN agent_conversations c ON c.id=r.conversation_id WHERE ${eligible}`;
}
function importRows(db, entity, accountId) {
  return db
    .prepare(`SELECT * FROM (${chatRows(entity)}) WHERE account_id IS ? ORDER BY id`)
    .all(accountId);
}

function installChatTriggers(db) {
  for (const [entity, spec] of Object.entries(entities)) {
    const conversation = entity === "conversation";
    const { table, column } = spec;
    const member = `entity='${entity}' AND local_id=OLD.id AND item_id=OLD.${column}`;
    const suspend = (
      condition = "1"
    ) => `UPDATE sync_binding SET state='suspended',reason='account_change' WHERE state='active'
      AND ${condition} AND EXISTS (SELECT 1 FROM sync_membership WHERE ${member});`;
    const source = conversation ? "NEW.id" : "NEW.conversation_id";
    const scope = `FROM agent_conversations c JOIN sync_binding b ON b.account_id IS c.account_id
      WHERE c.id=${source} AND ${eligible} AND NEW.${column} IS NOT NULL`;
    const dirty = `INSERT INTO sync_dirty(entity,item_id)
      SELECT '${entity}',NEW.${column} ${scope} AND b.state IN ('active','suspended')
        AND EXISTS (SELECT 1 FROM sync_membership WHERE entity='${entity}' AND local_id=NEW.id
          AND item_id=NEW.${column} AND library_id=b.library_id)
      ON CONFLICT(entity,item_id) DO UPDATE SET generation=generation+1;`;
    const changed = Object.values(spec.fields)
      .map((col) => `OLD.${col} IS NOT NEW.${col}`)
      .join(" OR ");
    const family = conversation
      ? `((${member}) OR (entity='message' AND local_id IN
          (SELECT id FROM agent_messages WHERE conversation_id=OLD.id)))`
      : member;
    const retire = `INSERT INTO sync_dirty(entity,item_id,deleted)
      SELECT entity,item_id,1 FROM sync_membership WHERE ${family}
      ON CONFLICT(entity,item_id) DO UPDATE SET generation=generation+1,deleted=1;
      UPDATE sync_membership SET local_id=-rowid WHERE ${family};`;
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS sync_${table}_insert AFTER INSERT ON ${table}
      WHEN sync_origin()='user' BEGIN
        INSERT OR IGNORE INTO sync_membership(entity,local_id,item_id,library_id)
        SELECT '${entity}',NEW.id,NEW.${column},b.library_id ${scope} AND b.state='active'
        ${
          conversation
            ? ""
            : `AND EXISTS (SELECT 1 FROM sync_membership WHERE entity='conversation'
          AND local_id=c.id AND item_id=c.client_conversation_id AND library_id=b.library_id)`
        };
        ${dirty}
      END;
      CREATE TRIGGER IF NOT EXISTS sync_${table}_edit AFTER UPDATE ON ${table}
        WHEN sync_origin()='user' AND (${changed}) BEGIN ${dirty} END;
      CREATE TRIGGER IF NOT EXISTS sync_${table}_remove BEFORE DELETE ON ${table}
        WHEN sync_origin()='user' BEGIN ${retire} END;
      CREATE TRIGGER IF NOT EXISTS sync_${table}_erase BEFORE DELETE ON ${table}
        WHEN sync_origin() IN ('account_change','maintenance') BEGIN
        ${suspend("sync_origin()='account_change'")}
        INSERT OR REPLACE INTO sync_evicted(entity,item_id,action)
          SELECT entity,item_id,'detach' FROM sync_membership WHERE ${family};
      END;`);
    if (conversation)
      db.exec(`
        CREATE TRIGGER IF NOT EXISTS sync_chat_account BEFORE UPDATE OF account_id ON agent_conversations
          WHEN OLD.account_id IS NOT NEW.account_id BEGIN ${suspend()} END;
        CREATE TRIGGER IF NOT EXISTS sync_chat_container AFTER UPDATE OF space_id,folder_id ON agent_conversations
          WHEN (NEW.space_id IS NOT NULL OR NEW.folder_id IS NOT NULL)
            AND NOT EXISTS (SELECT 1 FROM spaces WHERE kind='private' AND
              id IN (NEW.space_id,(SELECT space_id FROM folders WHERE id=NEW.folder_id)))
          BEGIN
            INSERT OR REPLACE INTO sync_evicted(entity,item_id,action)
              SELECT entity,item_id,'detach' FROM sync_membership WHERE ${family};
          END;
        CREATE TRIGGER IF NOT EXISTS sync_chat_trash BEFORE UPDATE OF deleted_at ON agent_conversations
          WHEN NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL AND sync_origin()='user'
          BEGIN ${retire} END;`);
  }

  // Do not depend on recursive_triggers. Detach the full subtree in one
  // transaction. Only the root needs a wire op, even if it never made it
  // into a batch. Its negative membership has no access to the editor row.
  const family = `WITH RECURSIVE tree(id,client_id) AS (
    SELECT NEW.id,NEW.client_conversation_id
    UNION SELECT c.id,c.client_conversation_id FROM agent_conversations c
      JOIN tree ON c.parent_client_conversation_id=tree.client_id
      WHERE c.account_id IS NEW.account_id
  ) SELECT id FROM tree`;
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS sync_chat_privacy AFTER UPDATE OF device_only ON agent_conversations
    WHEN OLD.device_only=0 AND NEW.device_only=1 AND EXISTS (
      SELECT 1 FROM sync_membership WHERE entity='conversation' AND local_id=NEW.id
        AND item_id=NEW.client_conversation_id)
    BEGIN
      INSERT OR REPLACE INTO sync_evicted(entity,item_id,action)
        SELECT entity,item_id,'detach' FROM sync_membership
        WHERE (entity='message' AND local_id IN (SELECT id FROM agent_messages WHERE conversation_id IN (${family})))
          OR (entity='conversation' AND local_id<>NEW.id AND local_id IN (${family}));
      UPDATE agent_conversations SET device_only=1 WHERE id<>NEW.id AND id IN (${family});
      UPDATE sync_membership SET local_id=-rowid
        WHERE entity='conversation' AND item_id=NEW.client_conversation_id;
      INSERT INTO sync_dirty(entity,item_id,withdraw) VALUES ('conversation',NEW.client_conversation_id,1)
        ON CONFLICT(entity,item_id) DO UPDATE SET generation=generation+1,withdraw=1,deleted=0,retry_group=NULL,held_reason=NULL;
    END;`);
}

module.exports = { entities, chatRows, importRows, installChatTriggers };

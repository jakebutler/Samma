const fs = require("node:fs");
const path = require("node:path");
const { canonicalJson, sha256 } = require("./canonicalJson");
const { uuidv4, uuidv5 } = require("./ids");
const {
  registerJournal,
  detachLocal,
  withOrigin,
  markDirty,
  addMembership,
  eligibleSpace,
  reenrollId,
} = require("./journal");
const { mergeScalar, recordDecision, equal } = require("./merge/scalar");
const variants = require("./merge/variants");
const blobs = require("./blobs");
const inventory = require("./inventory");
const { rememberSnapshot } = require("./history");
const { adapters, importable } = require("./adapters");
const editions = adapters.transcript_edition;
const account = require("./accountEntities");
const {
  historyEnabled,
  voiceSamplesEnabled,
  forgottenSampleTombstoneSql,
  storePolicy,
  reenrollHistory,
  queuePurge,
} = require("./policy");
const chat = require("./chatEntities");
const attachments = require("./attachments");
const { scrubForgottenVoice } = require("./voicePrivacy");
const operationQueues = new WeakMap();
const BATCH_LIMIT = 1048576;
const parse = (text, fallback = {}) => (text == null ? fallback : JSON.parse(text));
function defaultMarkdown(input) {
  try {
    const module = require("./merge/markdownMerge");
    return (module.mergeMarkdown || module)(input);
  } catch (error) {
    if (error.code === "MODULE_NOT_FOUND" && error.message.includes("./merge/markdownMerge"))
      return { status: "conflict" };
    throw error;
  }
}
// db is the app's DatabaseManager (its db property is the one SQLite connection).
// writerIdStore supplies async get(key)/set(key, writerId), backed by the keychain
// in production. The default key includes the database's path and inode.
function createSyncEngine({
  db: database,
  transport: connection,
  timeoutMs = 30000,
  binding,
  now = () => new Date().toISOString(),
  uuid = uuidv4,
  mergeMarkdown = defaultMarkdown,
  writerIdStore,
  writerIdKey,
  writerVersion = 1,
  onRemoteApply,
  isConversationBusy = () => false,
  maxPullItems = 500,
  maxPullBytes = 4000000,
  attachmentDirectory,
  attachmentDir,
  maxAttachmentBytes = 0,
  maxBlobBytes = 4 * blobs.CHUNK_SIZE,
}) {
  const db = database.db || database;
  attachments.setAttachmentDirectory(db, attachmentDirectory || attachmentDir);
  registerJournal(db);
  require("./localSchema").createSyncSchema(database);
  const existing = db.prepare("SELECT * FROM sync_binding").get();
  if (
    existing &&
    binding &&
    (existing.library_id !== binding.library_id || existing.instance_id !== binding.instance_id)
  )
    throw new Error("binding_not_empty");
  if (!existing) {
    if (!binding) throw new Error("binding_required");
    if (
      db
        .prepare("SELECT 1 FROM sync_membership WHERE library_id<>? LIMIT 1")
        .get(binding.library_id) ||
      db.prepare("SELECT 1 FROM sync_shadow LIMIT 1").get()
    )
      throw new Error("binding_not_empty");
    const spaceId = database.getPrivateSpaceId?.();
    if (
      spaceId == null ||
      !db
        .prepare("SELECT 1 FROM spaces WHERE id=? AND kind='private' AND deleted_at IS NULL")
        .get(spaceId)
    )
      throw new Error("private_space_unavailable");
    withOrigin(db, "maintenance", () => {
      require("./journal").installTriggers(db);
      db.prepare(
        `INSERT INTO sync_binding(singleton,library_id,instance_id,epoch,device_id,writer_id,cursor,chain,next_batch_no,state,backend,space_id,account_id)
      VALUES (1,?,?,?,?,?,?,?,?,?,?,?,(SELECT account_id FROM spaces WHERE id=?))`
      ).run(
        binding.library_id,
        binding.instance_id,
        binding.epoch ?? 1,
        binding.device_id,
        binding.writer_id || uuid(),
        binding.cursor ?? 0,
        binding.chain ?? "",
        binding.next_batch_no ?? 1,
        binding.state || "active",
        JSON.stringify(binding.backend || {}),
        spaceId,
        spaceId
      );
      db.prepare("UPDATE sync_meta SET schema_cookie=?").run(
        db.pragma("schema_version", { simple: true })
      );
    });
  }
  // Wrap the RPCs themselves so inventory pages and individual blob chunks
  // also release the queue on timeout. A late reply cannot enter the engine.
  const transport = Object.fromEntries(
    [
      "hello",
      "push",
      "pull",
      "inventory",
      "putBlobChunks",
      "getBlob",
      "setPolicy",
      "attachmentReserve",
      "attachmentStored",
      "createAttachmentUpload",
      "headAttachmentUpload",
      "patchAttachmentUpload",
      "getAttachment",
    ].map((method) => [
      method,
      async (...args) => {
        checkBinding();
        let timer;
        try {
          return await Promise.race([
            new Promise((_, reject) => {
              timer = setTimeout(
                () => reject(Object.assign(new Error("sync_timeout"), { code: "network" })),
                timeoutMs
              );
            }),
            connection[method](...args),
          ]);
        } finally {
          clearTimeout(timer);
        }
      },
    ])
  );
  const bound = () => db.prepare("SELECT * FROM sync_binding").get();
  // An interrupted session has no live owner on this connection.
  editions.capturePending(db);
  adapters.person.capturePending(db);
  adapters.voice_sample.capturePending(db);
  let lastStatus = "idle";
  let canPushChats = false;
  let movedGeneration;
  let canSyncAttachments = false;
  let initializedGeneration;
  let operationBinding;
  function inactiveStatus(binding) {
    return {
      status: binding?.state || "unbound",
      ...(binding?.reason && { reason: binding.reason }),
    };
  }
  function checkBinding(expected = operationBinding) {
    const current = bound();
    if (
      !current ||
      current.library_id !== expected.library_id ||
      current.epoch !== expected.epoch ||
      current.writer_id !== expected.writer_id ||
      current.generation !== expected.generation ||
      current.state !== "active"
    ) {
      throw Object.assign(new Error("binding_changed"), { code: "binding_changed" });
    }
  }
  function serialized(fn) {
    const previous = operationQueues.get(db) || Promise.resolve();
    const result = previous.then(() =>
      networkSafe(async () => {
        const requested = bound();
        if (!requested || requested.state !== "active") return inactiveStatus(requested);
        operationBinding = requested;
        checkBinding();
        editions.capturePending(db);
        adapters.person.capturePending(db);
        adapters.voice_sample.capturePending(db);
        return fn();
      })
    );
    operationQueues.set(
      db,
      result.catch(() => {})
    );
    return result;
  }
  const origin = () => ({ device_id: bound().device_id, client_time: now() });
  const shadow = (entity, id) => {
    const row = db
      .prepare("SELECT * FROM sync_shadow WHERE entity=? AND item_id=?")
      .get(entity, id);
    return row
      ? {
          ...row,
          id,
          fields: parse(row.fields),
          field_revs: parse(row.field_revs),
          unknown: parse(row.unknown),
          deleted: !!row.deleted,
          origin: parse(row.origin),
        }
      : {
          id,
          entity,
          seq: 0,
          lifecycle_rev: 0,
          fields: {},
          field_revs: {},
          unknown: {},
          deleted: false,
          absent: true,
        };
  };
  function personForgotten(personId) {
    if (!personId) return false;
    if (shadow("person", personId).deleted) return true;
    return !!db.prepare("SELECT deleted_at FROM people WHERE id=?").get(personId)?.deleted_at;
  }
  function queueForgottenSampleTombstone(itemId, libraryId) {
    // Forget removed the unpushed row. The server has the sample only once
    // this receipt lands, so the delete has to be queued from the ack.
    db.prepare(
      `INSERT INTO sync_membership(entity,item_id,library_id,local_id)
       VALUES ('voice_sample',?,?,-(SELECT COALESCE(MAX(rowid),0)+1 FROM sync_membership))
       ON CONFLICT(entity,item_id,library_id) DO UPDATE SET local_id=-rowid`
    ).run(itemId, libraryId);
    db.prepare(
      `INSERT INTO sync_dirty(entity,item_id,deleted,held_reason)
       VALUES ('voice_sample',?,1,NULL)
       ON CONFLICT(entity,item_id) DO UPDATE SET
         generation=generation+1, deleted=1, held_reason=NULL`
    ).run(itemId);
  }
  function redactForgottenSamples(items) {
    const people = new Set();
    for (const item of items) {
      if (item?.entity !== "voice_sample" || item.deleted) continue;
      const personId = item.fields?.person_id;
      if (personId && personForgotten(personId)) people.add(personId);
    }
    for (const personId of people) scrubForgottenVoice(db, personId);
  }
  function forgottenPeopleInBatch(requests, metadata) {
    const people = new Set();
    requests.forEach((request, index) => {
      const meta = metadata[index];
      if (request.entity === "person" && request.op === "delete") people.add(request.id);
      if (request.entity !== "voice_sample") return;
      const personId =
        request.set?.person_id || meta?.base?.fields?.person_id || meta?.local?.person_id;
      if (personId && personForgotten(personId)) people.add(personId);
    });
    return people;
  }
  const saveShadow = (item) => {
    if (item.entity === "note" && item.deleted) editions.retire(db, item.id);
    if (item.entity === "person" && !item.deleted)
      db.prepare(
        `UPDATE sync_dirty SET held_reason=NULL WHERE entity='voice_sample' AND held_reason='person_missing'
         AND item_id IN (SELECT id FROM voice_samples WHERE person_id=?)`
      ).run(item.id);
    if (item.entity === "transcript_edition" && typeof item.fields.note_id === "string")
      db.prepare(
        `UPDATE sync_dirty SET held_reason=NULL WHERE entity='note'
        AND item_id=? AND held_reason='missing_transcript_edition'`
      ).run(item.fields.note_id);
    // A parent delete rejected by the server can run again once a child
    // actually leaves that parent, including a child evicted on this Mac.
    if (item.entity === "folder") {
      const previous = shadow("folder", item.id).fields;
      const previousParent = previous.parent_id;
      if (previousParent && previousParent !== item.fields.parent_id)
        db.prepare(
          "UPDATE sync_dirty SET held_reason=NULL WHERE entity='folder' AND item_id=? AND held_reason='folder_graph' AND deleted=1"
        ).run(previousParent);
    }
    if (item.entity === "conversation" && !item.deleted)
      db.prepare(
        "UPDATE sync_dirty SET held_reason=NULL WHERE held_reason='conversation_missing'"
      ).run();
    const known = adapters[item.entity]?.FIELDS || [];
    db.prepare(
      `INSERT INTO sync_shadow(entity,item_id,seq,lifecycle_rev,fields,field_revs,unknown,deleted,origin,known_seq,withdrawn)
      VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(entity,item_id) DO UPDATE SET seq=excluded.seq,lifecycle_rev=excluded.lifecycle_rev,
      fields=excluded.fields,field_revs=excluded.field_revs,unknown=excluded.unknown,deleted=excluded.deleted,origin=excluded.origin,known_seq=excluded.known_seq,withdrawn=excluded.withdrawn`
    ).run(
      item.entity,
      item.id,
      item.seq,
      item.lifecycle_rev,
      JSON.stringify(item.fields),
      JSON.stringify(item.field_revs),
      JSON.stringify(
        Object.fromEntries(Object.entries(item.fields).filter(([key]) => !known.includes(key)))
      ),
      item.deleted ? 1 : 0,
      JSON.stringify(item.origin || {}),
      Math.max(item.seq, item.lifecycle_rev, ...Object.values(item.field_revs)),
      item.withdrawn ? 1 : 0
    );
  };
  function local(entity, id) {
    const adapter = adapters[entity];
    const member = db
      .prepare("SELECT local_id FROM sync_membership WHERE entity=? AND item_id=?")
      .get(entity, id);
    if (member?.local_id < 0) {
      if (adapter?.key) {
        const dirty = db
          .prepare("SELECT deleted,generated_fields FROM sync_dirty WHERE entity=? AND item_id=?")
          .get(entity, id);
        const old = shadow(entity, id);
        if (!dirty?.deleted && dirty?.generated_fields)
          return { row: null, fields: parse(dirty.generated_fields), deleted: false };
        if (!dirty && !old.absent && !old.deleted)
          return { row: null, fields: blobs.decodeFields(db, old.fields), deleted: false };
      }
      return { row: null, fields: {}, deleted: true };
    }
    const row = adapter?.readRow(db, id);
    if (adapter?.immutable)
      return { row, fields: row ? adapter.toFields(db, row) : {}, deleted: !row };
    if (
      adapter &&
      (!row ||
        row.id !== member?.local_id ||
        !(account.entities[entity]
          ? row.account_id === bound().account_id
          : entity === "person"
            ? row.account_id === bound().account_id
            : entity === "voice_sample"
              ? true
              : eligibleSpace(db, bound(), row.space_id)))
    ) {
      const old = shadow(entity, id);
      const dirty = db
        .prepare("SELECT deleted FROM sync_dirty WHERE entity=? AND item_id=?")
        .get(entity, id);
      if (!old.absent && !dirty?.deleted)
        return { row: null, fields: blobs.decodeFields(db, old.fields), deleted: old.deleted };
      return { row: null, fields: {}, deleted: true };
    }
    const fields = row ? adapter.toFields(db, row) : {};
    return { row, fields, deleted: !row || !!row.deleted_at };
  }
  function apply(item, previousFields) {
    if (!adapters[item.entity]) {
      adapters.folder.inbox(db, item, "unknown_entity");
      return false;
    }
    if (
      db
        .prepare("SELECT 1 FROM sync_evicted WHERE entity=? AND item_id=?")
        .get(item.entity, item.id)
    ) {
      db.prepare("DELETE FROM sync_inbox WHERE item_id=?").run(item.id);
      return true;
    }
    if (
      item.entity === "transcript_edition" &&
      !item.deleted &&
      editions.transcriptFormatDecision(item.fields?.format_version) === "park"
    ) {
      adapters.folder.inbox(db, item, "unsupported_transcript_format");
      return false;
    }
    try {
      const key = adapters[item.entity].key;
      const removedKey =
        item.deleted && key && (previousFields ?? shadow(item.entity, item.id).fields)[key];
      const fields = item.deleted ? {} : blobs.decodeFields(db, item.fields);
      const result = adapters[item.entity].applyItem({
        db: database,
        binding: bound(),
        wireFields: item.fields,
        item: { ...item, fields },
        now,
      });
      if (result.applied && item.entity !== "attachment") {
        if (result.noteId) onRemoteApply?.("note", result.noteId);
        else if (!adapters[item.entity].immutable) onRemoteApply?.(item.entity, item.id);
        // A tombstone for the displayed identity can expose another live item
        // for the same word/trigger (including one downloaded on an older page).
        if (typeof removedKey === "string") {
          const alternate = db
            .prepare(
              `SELECT s.item_id FROM sync_shadow s
            WHERE s.entity=? AND s.item_id<>? AND NOT s.deleted
            AND fold_key(json_extract(s.fields,'$.${key}'))=fold_key(?)
            AND NOT EXISTS (SELECT 1 FROM sync_evicted e WHERE e.entity=s.entity AND e.item_id=s.item_id)
            AND NOT EXISTS (SELECT 1 FROM sync_dirty d WHERE d.entity=s.entity AND d.item_id=s.item_id)
            AND NOT EXISTS (SELECT 1 FROM sync_membership m WHERE m.entity=s.entity AND m.item_id=s.item_id AND m.local_id>=0)
            ORDER BY s.item_id LIMIT 1`
            )
            .get(item.entity, item.id, removedKey);
          if (alternate) apply(shadow(item.entity, alternate.item_id));
        }
      }
      return result.applied;
    } catch (error) {
      blobs.rememberMissing(db, item.fields);
      // A revert may reuse an edition whose cached bytes have gone away.
      // Its reference is on the edition, not on this incoming note.
      if (
        item.entity === "note" &&
        error.message === "blob_missing" &&
        typeof item.fields.transcript_edition === "string"
      ) {
        const edition = editions.readRow(db, item.fields.transcript_edition);
        if (edition?.note_id === item.id) blobs.rememberMissing(db, editions.toFields(db, edition));
      }
      adapters.folder.inbox(db, item, error.message);
      return false;
    }
  }
  function frozen() {
    return db.prepare("SELECT * FROM sync_ops WHERE state<>'done' ORDER BY rowid LIMIT 1").get();
  }
  function recordInvalid(dirty, error) {
    db.prepare(
      "INSERT OR IGNORE INTO sync_decisions(id,kind,item_id,detail,created_at) VALUES (?,'invalid_local_fields',?,?,?)"
    ).run(
      uuidv5(bound().library_id, `invalid:${dirty.item_id}:${dirty.generation}`),
      dirty.item_id,
      JSON.stringify({ code: error instanceof SyntaxError ? "invalid_json" : error.message }),
      now()
    );
    db.prepare(
      "UPDATE sync_dirty SET held_reason='invalid_local_fields' WHERE entity=? AND item_id=?"
    ).run(dirty.entity, dirty.item_id);
  }
  function busy(item) {
    const parent = adapters[item.entity]?.conversationId?.(db, item);
    if (!parent) return false;
    const row = db
      .prepare("SELECT id FROM agent_conversations WHERE client_conversation_id=?")
      .get(parent);
    return !!row && isConversationBusy(row.id);
  }
  function updateChatHolds() {
    const hold = db.prepare("UPDATE sync_dirty SET held_reason=? WHERE entity=? AND item_id=?");
    for (const row of db
      .prepare(
        `SELECT entity,item_id AS id,held_reason,withdraw FROM sync_dirty
        WHERE entity IN ('conversation','message')
          AND (held_reason IS NULL OR held_reason IN ('busy','backend_too_old'))`
      )
      .all()) {
      // A privacy withdrawal never waits for a running turn.
      const reason = !canPushChats ? "backend_too_old" : !row.withdraw && busy(row) ? "busy" : null;
      if (row.held_reason !== reason) hold.run(reason, row.entity, row.id);
    }
  }
  function freeze() {
    return withOrigin(db, "maintenance", () => {
      const pending = frozen();
      if (pending) return pending;
      const b = bound();
      if (b.state !== "active") return null;
      updateChatHolds();
      for (const member of db
        .prepare(
          "SELECT m.* FROM sync_membership m JOIN folders f ON f.id=m.local_id WHERE m.entity='folder' AND m.library_id=? AND f.is_default=1 AND f.default_key IS NOT NULL ORDER BY f.id"
        )
        .all(b.library_id)) {
        if (!shadow("folder", member.item_id).absent) continue;
        const row = adapters.folder.readRow(db, member.item_id);
        const stableId = uuidv5(b.library_id, `folder:default:${row.default_key}`);
        if (stableId === member.item_id) continue;
        if (
          adapters.folder.readRow(db, stableId) ||
          db
            .prepare("SELECT 1 FROM sync_membership WHERE entity='folder' AND item_id=?")
            .get(stableId)
        ) {
          db.prepare("UPDATE folders SET default_key=NULL,is_default=0 WHERE id=?").run(row.id);
          db.prepare(
            "INSERT OR IGNORE INTO sync_decisions(id,kind,item_id,detail,created_at) VALUES (?,'duplicate_default_key',?,?,?)"
          ).run(
            uuidv5(b.library_id, `duplicate-default:${member.item_id}`),
            member.item_id,
            JSON.stringify({ default_key: row.default_key, stableId }),
            now()
          );
          continue;
        }
        db.prepare("UPDATE folders SET client_folder_id=? WHERE id=?").run(stableId, row.id);
        db.prepare(
          "UPDATE sync_membership SET item_id=? WHERE entity='folder' AND item_id=? AND library_id=?"
        ).run(stableId, member.item_id, b.library_id);
        db.prepare("UPDATE sync_dirty SET item_id=? WHERE entity='folder' AND item_id=?").run(
          stableId,
          member.item_id
        );
        db.prepare("UPDATE sync_deferred_links SET parent_id=? WHERE parent_id=?").run(
          stableId,
          member.item_id
        );
      }
      // The old parent must release its name before its replacement is created.
      // A server-side child blocks that delete, so briefly clear its wire parent
      // while keeping its editor placement and dirty generation for the final link.
      const replacements = new Map(
        db
          .prepare(
            `
        SELECT r.item_id,r.restored_from FROM sync_membership r JOIN sync_dirty old
          ON old.entity='folder' AND old.item_id=r.restored_from AND old.deleted=1
        WHERE r.entity='folder' AND r.local_id>=0`
          )
          .all()
          .map((r) => [r.item_id, r.restored_from])
      );
      const metadata = [];
      const requests = [];
      const rows = db
        .prepare(
          `SELECT d.* FROM sync_dirty d LEFT JOIN sync_membership m ON d.entity=m.entity AND d.item_id=m.item_id
        WHERE d.held_reason IS NULL AND (d.purge OR (m.library_id=?
          AND (d.entity<>'dictation' OR ?)
          AND (d.entity<>'voice_sample' OR ? OR (${forgottenSampleTombstoneSql("d")}))
          AND (d.withdraw OR NOT EXISTS (SELECT 1 FROM sync_inbox i WHERE i.item_id=d.item_id AND i.reason NOT IN ('awaiting_ack','recording_in_progress')))))
        ORDER BY CASE d.entity WHEN 'folder' THEN 0 ELSE 1 END,d.rowid`
        )
        .all(b.library_id, Number(historyEnabled(b)), Number(voiceSamplesEnabled(b)));
      // Creates need roots first; cascading deletes need children first.
      const rank = (dirty) => {
        if (dirty.withdraw) return -3;
        if (dirty.entity === "message") return dirty.deleted && !dirty.restore_tombstone ? -2 : 3;
        if (dirty.entity === "transcript_edition") return 1;
        if (dirty.entity === "person") return 2;
        if (dirty.entity === "voice_sample") return 4;
        if (dirty.entity === "attachment") return dirty.deleted ? -3 : 3;
        if (dirty.entity !== "folder") return 2;
        const row = adapters.folder.readRow(db, dirty.item_id);
        const parent = row?.parent_folder_id || shadow("folder", dirty.item_id).fields.parent_id;
        return dirty.deleted ? (parent ? -2 : -1) : parent ? 1 : 0;
      };
      // Drain one retry group at a time. Select it with the first pushable
      // item so groups waiting on blobs cannot starve unrelated changes.
      rows.sort(
        (a, c) =>
          c.purge - a.purge ||
          Number(!!c.retry_group) - Number(!!a.retry_group) ||
          rank(a) - rank(c)
      );
      let group;
      for (const dirty of rows) {
        if (requests.length && dirty.purge !== rows[0].purge) break;
        if (requests.length && dirty.retry_group !== group) continue;
        const adapter = adapters[dirty.entity];
        if (!adapter || (!dirty.deleted && replacements.has(dirty.item_id))) continue;
        const base = shadow(dirty.entity, dirty.item_id);
        const restoringChildren =
          dirty.restore_tombstone &&
          dirty.entity === "conversation" &&
          db
            .prepare(
              `SELECT 1 FROM sync_dirty d JOIN sync_shadow s USING(entity,item_id)
            WHERE d.entity='message' AND d.restore_tombstone AND s.lifecycle_rev=0
              AND json_extract(d.generated_fields,'$.conversation_id')=?`
            )
            .get(dirty.item_id);
        if (restoringChildren && base.lifecycle_rev) continue;
        if (dirty.withdraw && !restoringChildren) {
          const request = {
            id: dirty.item_id,
            entity: dirty.entity,
            op: "withdraw",
            origin: origin(),
          };
          if (
            requests.length &&
            (requests.length >= 200 ||
              Buffer.byteLength(canonicalJson([...requests, request])) > BATCH_LIMIT)
          )
            break;
          group = dirty.retry_group;
          requests.push(request);
          metadata.push({ id: dirty.item_id, entity: dirty.entity, generation: dirty.generation });
          continue;
        }
        let current, baseFields;
        try {
          current = dirty.purge
            ? { deleted: true, fields: {} }
            : local(dirty.entity, dirty.item_id);
          baseFields = dirty.purge
            ? {}
            : adapter.immutable
              ? base.fields
              : blobs.decodeFields(db, base.fields);
        } catch (error) {
          if (error.message === "blob_missing") continue;
          if (!(error instanceof SyntaxError) && error.message !== "blob_hash_mismatch")
            throw error;
          recordInvalid(dirty, error);
          continue;
        }
        if (
          adapter.immutable &&
          !dirty.deleted &&
          current.row &&
          !editions.owned(db, current.row.note_id)
        ) {
          // A pending note delete may still be undone. Its receipt retires
          // acknowledged editions. Unpublished creates never leave this Mac.
          if (!base.lifecycle_rev) editions.cancelUnsent(db, current.row);
          continue;
        }
        if (
          !dirty.restore_tombstone &&
          base.lifecycle_rev === 0 &&
          (dirty.deleted || current.deleted)
        ) {
          // An ambiguous create is returned by frozen() above. Only discard
          // a delete when no request ever established this server identity.
          db.prepare("DELETE FROM sync_dirty WHERE entity=? AND item_id=?").run(
            dirty.entity,
            dirty.item_id
          );
          db.prepare(
            "INSERT OR REPLACE INTO sync_cancelled_creates(entity,item_id,generated_fields) VALUES (?,?,?)"
          ).run(dirty.entity, dirty.item_id, dirty.generated_fields);
          if (
            !current.row &&
            !account.entities[dirty.entity] &&
            !db
              .prepare("SELECT 1 FROM sync_evicted WHERE entity=? AND item_id=?")
              .get(dirty.entity, dirty.item_id)
          )
            db.prepare(
              "DELETE FROM sync_membership WHERE entity=? AND item_id=? AND library_id=?"
            ).run(dirty.entity, dirty.item_id, b.library_id);
          continue;
        }
        if (!current.deleted && !dirty.deleted && base.lifecycle_rev === 0) {
          const cancelled = db
            .prepare(
              "DELETE FROM sync_cancelled_creates WHERE entity=? AND item_id=? RETURNING generated_fields"
            )
            .get(dirty.entity, dirty.item_id);
          if (cancelled?.generated_fields)
            db.prepare("UPDATE sync_dirty SET generated_fields=? WHERE entity=? AND item_id=?").run(
              cancelled.generated_fields,
              dirty.entity,
              dirty.item_id
            );
        }
        const waitingFor = replacements.get(current.fields.parent_id ?? current.fields.folder_id);
        const releaseParent =
          waitingFor &&
          !dirty.deleted &&
          dirty.entity === "folder" &&
          baseFields.parent_id === waitingFor;
        if (waitingFor && !dirty.deleted && !releaseParent) continue;
        let set = {};
        const clear = [];
        let op;
        if (base.absent || base.lifecycle_rev === 0) {
          op = "create";
          if (dirty.restore_tombstone && dirty.entity === "message")
            set = parse(dirty.generated_fields);
          else if (dirty.restore_tombstone && dirty.entity === "conversation") set = { title: "" };
          else if (dirty.restore_tombstone && current.deleted)
            set =
              adapter.placeholder?.(dirty.item_id) ??
              (dirty.entity === "note"
                ? { title: "Deleted note", body: "", note_type: "personal", created_at: now() }
                : { name: `Deleted folder ${dirty.item_id}`, sort_order: 0 });
          else set = current.fields;
        } else if (dirty.deleted || current.deleted) op = "delete";
        else if (adapter.immutable || dirty.entity === "voice_sample") {
          const personId = current.fields.person_id || base.fields.person_id;
          if (personForgotten(personId) && base.lifecycle_rev > 0 && !base.deleted) {
            db.prepare(
              `UPDATE sync_dirty SET deleted=1, held_reason=NULL
               WHERE entity='voice_sample' AND item_id=?`
            ).run(dirty.item_id);
            dirty.deleted = 1;
            op = "delete";
            set = {};
          } else {
            db.prepare("DELETE FROM sync_dirty WHERE entity=? AND item_id=?").run(
              dirty.entity,
              dirty.item_id
            );
            continue;
          }
        } else {
          op = "patch";
          for (const key of adapter.FIELDS) {
            if (
              key === "transcript_edition" &&
              db
                .prepare(
                  "SELECT 1 FROM sync_inbox WHERE item_id=? AND reason='recording_in_progress'"
                )
                .get(dirty.item_id)
            )
              continue;
            if (!equal(current.fields[key], baseFields[key])) {
              if (Object.hasOwn(current.fields, key)) set[key] = current.fields[key];
              else clear.push(key);
            }
          }
          if (releaseParent) {
            delete set.parent_id;
            clear.push("parent_id");
          }
          if (!Object.keys(set).length && !clear.length) {
            db.prepare("DELETE FROM sync_dirty WHERE entity=? AND item_id=? AND generation=?").run(
              dirty.entity,
              dirty.item_id,
              dirty.generation
            );
            continue;
          }
        }
        // A busy or split-off create must not strand its children in a
        // rejected batch. A fork may also precede its parent in an archive.
        if (op === "create" && dirty.entity === "voice_sample" && set.person_id) {
          if (personForgotten(set.person_id)) {
            db.prepare("DELETE FROM sync_dirty WHERE entity='voice_sample' AND item_id=?").run(
              dirty.item_id
            );
            db.prepare(
              "INSERT OR REPLACE INTO sync_cancelled_creates(entity,item_id) VALUES ('voice_sample',?)"
            ).run(dirty.item_id);
            db.prepare("DELETE FROM sync_membership WHERE entity='voice_sample' AND item_id=?").run(
              dirty.item_id
            );
            continue;
          }
          if (
            !shadow("person", set.person_id).lifecycle_rev &&
            !requests.some((request) => request.id === set.person_id && request.op === "create")
          ) {
            db.prepare(
              "UPDATE sync_dirty SET held_reason='person_missing' WHERE entity=? AND item_id=?"
            ).run(dirty.entity, dirty.item_id);
            continue;
          }
        }
        const parent =
          dirty.entity === "message"
            ? set.conversation_id
            : dirty.entity === "conversation"
              ? set.fork_parent_id
              : null;
        if (
          op === "create" &&
          parent &&
          !shadow("conversation", parent).lifecycle_rev &&
          !requests.some((request) => request.id === parent && request.op === "create")
        ) {
          db.prepare(
            "UPDATE sync_dirty SET held_reason='conversation_missing' WHERE entity=? AND item_id=?"
          ).run(dirty.entity, dirty.item_id);
          continue;
        }
        if (base.deleted && op === "delete") {
          db.prepare("DELETE FROM sync_dirty WHERE entity=? AND item_id=?").run(
            dirty.entity,
            dirty.item_id
          );
          continue;
        }
        try {
          set = blobs.encodeFields(db, set);
        } catch (error) {
          if (error.message !== "blob_too_large") throw error;
          recordInvalid(dirty, error);
          continue;
        }
        // Push has per-item savepoints. Even a prior create in this batch can
        // be rejected. Publish the pointer only after the edition's receipt,
        // leaving the note dirty while its other fields sync normally.
        const pointer = set.transcript_edition;
        const target = pointer && shadow("transcript_edition", pointer);
        const deferPointer = pointer && (!target.lifecycle_rev || target.deleted);
        if (deferPointer) {
          delete set.transcript_edition;
          if (!Object.keys(set).length && !clear.length) {
            db.prepare(
              `UPDATE sync_dirty SET held_reason='missing_transcript_edition'
              WHERE entity='note' AND item_id=? AND NOT EXISTS (SELECT 1 FROM sync_dirty
                WHERE entity='transcript_edition' AND item_id=? AND held_reason IS NULL)`
            ).run(dirty.item_id, pointer);
            continue;
          }
        }
        const expected = {
          lifecycle_rev: base.lifecycle_rev,
          seq: base.seq,
          fields: Object.fromEntries(
            [...Object.keys(set), ...clear].map((key) => [key, base.field_revs[key] || 0])
          ),
        };
        const request = {
          id: dirty.item_id,
          entity: dirty.entity,
          op,
          expected,
          set,
          clear,
          origin: dirty.purge ? { ...origin(), reason: "library_purge" } : origin(),
        };
        if (
          requests.length &&
          (requests.length >= 200 ||
            Buffer.byteLength(canonicalJson([...requests, request])) > BATCH_LIMIT)
        )
          break;
        group = dirty.retry_group;
        requests.push(request);
        metadata.push({
          id: dirty.item_id,
          entity: dirty.entity,
          generation: dirty.generation,
          blobRetry: dirty.blob_retry_generation === dirty.generation,
          base: { ...base, fields: baseFields },
          local: current.fields,
          intendedDeleted: !!dirty.deleted || current.deleted,
          ...(releaseParent && { releaseParent: true }),
          ...(deferPointer && { deferPointer: true }),
        });
      }
      if (!requests.length) return null;
      const requestBytes = canonicalJson(requests);
      const hash = sha256(requestBytes);
      db.prepare(
        "INSERT INTO sync_ops(batch_no,writer_id,request_hash,request_bytes,state,items) VALUES (?,?,?,?,'frozen',?)"
      ).run(b.next_batch_no, b.writer_id, hash, requestBytes, JSON.stringify(metadata));
      return frozen();
    });
  }
  // A purge can arrive on pull or as the conflict reply to an offline edit.
  // Its permanent tombstone supersedes any parked write to that identity.
  // A Mac that missed the pause needs the next identity before the next item.
  function applyPurge(item) {
    if (item.entity !== "dictation" || !item.deleted || item.origin?.reason !== "library_purge")
      return false;
    const binding = bound();
    const row = adapters.dictation.readRow(db, item.id);
    saveShadow(item);
    if (apply(item)) {
      db.prepare("DELETE FROM sync_dirty WHERE entity='dictation' AND item_id=?").run(item.id);
      if (row && binding.policy_rev > 0 && historyEnabled(binding))
        reenrollHistory(db, binding, row.id);
    }
    return true;
  }
  function mergeRemote(item, base, identity) {
    if (applyPurge(item)) return;
    const b = bound();
    if (busy(item)) {
      adapters.folder.inbox(db, { ...item, _mergeBase: base, _identity: identity }, "busy");
      return;
    }
    if (
      item.entity === "conversation" &&
      db
        .prepare("SELECT 1 FROM sync_dirty WHERE entity='conversation' AND item_id=? AND withdraw")
        .get(item.id)
    ) {
      saveShadow(item);
      db.prepare("DELETE FROM sync_inbox WHERE item_id=?").run(item.id);
      return;
    }
    if (item.withdrawn && chat.entities[item.entity]) {
      apply(item);
      saveShadow(item);
      return;
    }
    if (adapters[item.entity]?.immutable) {
      // The committed create owns provenance even when another Mac created
      // the same bytes. A pending deletion still has to follow that create.
      if (apply(item))
        db.prepare(
          "DELETE FROM sync_dirty WHERE entity=? AND item_id=? AND (NOT deleted OR ?)"
        ).run(item.entity, item.id, Number(item.deleted));
      saveShadow(item);
      return;
    }
    if (
      db
        .prepare("SELECT 1 FROM sync_evicted WHERE entity=? AND item_id=? AND action='detach'")
        .get(item.entity, item.id)
    ) {
      saveShadow(item);
      db.prepare("DELETE FROM sync_inbox WHERE item_id=?").run(item.id);
      return;
    }
    const current = local(item.entity, item.id);
    const dirty = db
      .prepare("SELECT * FROM sync_dirty WHERE entity=? AND item_id=?")
      .get(item.entity, item.id);
    const generated = base.absent && dirty?.generated_fields;
    if (generated) {
      // This create has a common ancestor even before its first local receipt:
      // both Macs generated the same variant. Only edits after creation compete.
      base = { ...base, fields: parse(generated), seq: item.lifecycle_rev };
    }
    const baseFields = base.fields;
    let remoteFields;
    try {
      remoteFields = item.deleted ? {} : blobs.decodeFields(db, item.fields);
    } catch (error) {
      if (error.message !== "blob_missing") throw error;
      blobs.rememberMissing(db, item.fields);
      adapters.folder.inbox(db, { ...item, _mergeBase: base, _identity: identity }, error.message);
      saveShadow(item);
      return;
    }
    const variant = (fields, recovered, serverSeq) => {
      if (item.entity === "attachment") return;
      if (account.entities[item.entity]) {
        recordDecision({
          db,
          id: uuidv5(b.library_id, `deleted_edit:${item.id}:${item.seq}`),
          itemId: item.id,
          kind: "delete_conflict",
          field: "fields",
          base: baseFields,
          local: current.deleted ? null : fields,
          remote: item.deleted ? null : fields,
          now,
        });
        return;
      }
      variants.createVariant({
        db: database,
        binding: b,
        itemId: item.id,
        entity: item.entity,
        fields,
        writerId: identity.writerId,
        batchNo: identity.batchNo,
        recovered,
        pullSeq: identity.pullSeq,
        serverSeq,
        now,
      });
    };
    if (
      item.deleted &&
      account.entities[item.entity]?.key &&
      !current.deleted &&
      base.absent &&
      dirty
    ) {
      // A create raced a permanent tombstone that this writer had never seen.
      saveShadow(item);
      const next = account.nextLife(db, item.entity, item.id, b.library_id);
      db.prepare("UPDATE sync_membership SET item_id=? WHERE entity=? AND item_id=?").run(
        next,
        item.entity,
        item.id
      );
      db.prepare("UPDATE sync_dirty SET item_id=? WHERE entity=? AND item_id=?").run(
        next,
        item.entity,
        item.id
      );
      db.prepare("DELETE FROM sync_inbox WHERE item_id=?").run(item.id);
      // Pull may already have seen the next life while the old create
      // awaited its receipt. Merge with that committed create using its
      // original empty base, just as a conflicting push would.
      const successor = shadow(item.entity, next);
      if (!successor.absent) mergeRemote(successor, base, identity);
      return;
    }
    if (item.deleted) {
      // A received folder tombstone can unfile a child before its own
      // tombstone arrives. That automatic root move is not an authored edit.
      const comparison = { ...baseFields };
      if (
        item.entity === "note" &&
        !current.fields.folder_id &&
        comparison.folder_id &&
        shadow("folder", comparison.folder_id).deleted
      )
        delete comparison.folder_id;
      if (!current.deleted && (dirty || identity.regression) && !equal(current.fields, comparison))
        variant(current.fields, true);
      apply(item);
      saveShadow(item);
      db.prepare("DELETE FROM sync_dirty WHERE entity=? AND item_id=?").run(item.entity, item.id);
      return;
    }
    if (current.deleted && (dirty || identity.regression)) {
      if (
        (!identity.regression && !generated && item.seq !== base.seq) ||
        !equal(remoteFields, baseFields)
      ) {
        // A conflicting delete receipt can arrive before the new edition.
        // Preserve its base and retry the recovered copy after the blob pull.
        if (
          item.entity === "note" &&
          remoteFields.transcript_edition &&
          (typeof remoteFields.transcript_edition !== "string" ||
            editions.readRow(db, remoteFields.transcript_edition)?.note_id !== item.id)
        ) {
          adapters.folder.inbox(
            db,
            { ...item, _mergeBase: base, _identity: identity },
            "missing_transcript_edition"
          );
          saveShadow(item);
          return;
        }
        variant(remoteFields, true, item.seq);
      }
      saveShadow(item);
      db.prepare("DELETE FROM sync_inbox WHERE entity=? AND item_id=?").run(item.entity, item.id);
      markDirty(db, item.entity, item.id, true);
      return;
    }
    const result = { ...remoteFields };
    let bodyConflict = false;
    for (const field of adapters[item.entity].FIELDS) {
      const unproven =
        base.unprovenFields?.includes(field) && !equal(current.fields[field], remoteFields[field]);
      const baseRev = base.field_revs?.[field] ?? base.seq ?? 0;
      const revised =
        (base.verifiedCursor == null ||
          (base.field_revs?.[field] != null && baseRev <= base.verifiedCursor)) &&
        item.field_revs[field] > baseRev;
      const reverted = revised && equal(remoteFields[field], baseFields[field]);
      // A peer receiving the old folder tombstone releases its notes to root.
      // Carry the note into its restored folder even if that release arrived first.
      if (
        field === "folder_id" &&
        !identity.regression &&
        !remoteFields.folder_id &&
        current.fields.folder_id &&
        baseFields.folder_id &&
        db
          .prepare(
            "SELECT 1 FROM sync_membership WHERE entity='folder' AND item_id=? AND restored_from=?"
          )
          .get(current.fields.folder_id, baseFields.folder_id)
      ) {
        result.folder_id = current.fields.folder_id;
        continue;
      }
      if (item.entity === "note" && unproven && field === "body") {
        bodyConflict = true;
      } else if (
        item.entity === "note" &&
        field === "body" &&
        reverted &&
        !equal(current.fields[field], baseFields[field])
      ) {
        // The reverted edits cannot be located in the final text. Preserve
        // a divergent local body, ignoring Markdown serializer noise as usual.
        bodyConflict = !require("./merge/markdownMerge").equivalentMarkdown(
          current.fields[field],
          remoteFields[field]
        );
      } else if (
        field === "body" &&
        item.entity === "note" &&
        !equal(current.fields[field], baseFields[field]) &&
        !equal(remoteFields[field], baseFields[field]) &&
        !equal(current.fields[field], remoteFields[field])
      ) {
        const merged = mergeMarkdown({
          base: baseFields[field] ?? "",
          local: current.fields[field] ?? "",
          remote: remoteFields[field] ?? "",
        });
        if (merged.status === "merged" && typeof merged.body === "string")
          result[field] = merged.body;
        else bodyConflict = true;
      } else {
        const merged = unproven
          ? { value: remoteFields[field], conflict: true }
          : mergeScalar({
              base: baseFields[field],
              local: current.fields[field],
              remote: remoteFields[field],
              remoteRevised: revised,
            });
        if (merged.value === undefined) delete result[field];
        else result[field] = merged.value;
        if (merged.conflict)
          recordDecision({
            db,
            id: uuidv5(
              b.library_id,
              `decision:${item.id}:${field}:${identity.writerId}:${identity.batchNo}:${item.seq}`
            ),
            itemId: item.id,
            field,
            base: baseFields[field],
            local: current.fields[field],
            remote: remoteFields[field],
            now,
          });
      }
    }
    // A file replacement is atomic. A scalar merge must never pair one
    // writer's hash with another writer's size, MIME or provenance.
    if (item.entity === "attachment" && result.hash)
      Object.assign(result, result.hash === remoteFields.hash ? remoteFields : current.fields);
    if (bodyConflict) variant(current.fields, false);
    const applied = apply({ ...item, fields: blobs.encodeFields(db, result) });
    saveShadow(item);
    if (applied) {
      if (!equal(result, remoteFields)) markDirty(db, item.entity, item.id);
      else
        db.prepare("DELETE FROM sync_dirty WHERE entity=? AND item_id=?").run(item.entity, item.id);
    } else {
      const reason = db
        .prepare("SELECT reason FROM sync_inbox WHERE item_id=?")
        .get(item.id)?.reason;
      adapters.folder.inbox(
        db,
        { ...item, _mergeBase: base, _identity: identity },
        reason || "unapplied",
        reason === "conversation_missing" ? [item.fields.conversation_id] : []
      );
    }
  }
  function pendingItems() {
    const op = frozen();
    return new Set(op ? parse(op.items, []).map((m) => m.id) : []);
  }
  function visibleBase(snapshot, queued) {
    if (!Object.hasOwn(queued, "_recordingBase")) return queued._mergeBase;
    const fields = { ...snapshot.fields };
    if (queued._recordingBase) fields.transcript_edition = queued._recordingBase;
    else delete fields.transcript_edition;
    return { ...snapshot, fields, field_revs: { ...snapshot.field_revs, transcript_edition: 0 } };
  }
  function processRemote(item, pending = pendingItems(), regressionBase) {
    const old = shadow(item.entity, item.id);
    if (!regressionBase && !old.absent && item.seq <= old.seq) return;
    if (applyPurge(item)) return;
    if (busy(item)) {
      adapters.folder.inbox(
        db,
        regressionBase ? { ...item, _mergeBase: regressionBase } : item,
        "busy"
      );
      return;
    }
    if (pending.has(item.id)) {
      adapters.folder.inbox(db, item, "awaiting_ack");
      return;
    }
    const identity = {
      writerId: bound().writer_id,
      pullSeq: item.seq,
      regression: !!regressionBase,
    };
    let dirty = db
      .prepare("SELECT * FROM sync_dirty WHERE entity=? AND item_id=?")
      .get(item.entity, item.id);
    if (dirty?.purge && !item.deleted) {
      // A peer edited the item after the cutover. Retry against that revision.
      saveShadow(item);
      return;
    }
    // An offline clone can publish a locally cancelled create later. Only
    // send a delete once the server actually reports that identity.
    const cancelled = db
      .prepare("SELECT generated_fields FROM sync_cancelled_creates WHERE entity=? AND item_id=?")
      .get(item.entity, item.id);
    if (cancelled) {
      if (!dirty) {
        if (!apply({ ...item, deleted: true, fields: {} })) return;
        markDirty(db, item.entity, item.id, true);
        dirty = { deleted: 1 };
      }
      if (cancelled.generated_fields)
        db.prepare("UPDATE sync_dirty SET generated_fields=? WHERE entity=? AND item_id=?").run(
          cancelled.generated_fields,
          item.entity,
          item.id
        );
      db.prepare("DELETE FROM sync_cancelled_creates WHERE entity=? AND item_id=?").run(
        item.entity,
        item.id
      );
    }
    if ((dirty || regressionBase) && adapters[item.entity]) {
      const queued = db.prepare("SELECT raw FROM sync_inbox WHERE item_id=?").get(item.id);
      const mergeBase =
        regressionBase || item._mergeBase || (queued && visibleBase(old, parse(queued.raw))) || old;
      try {
        mergeRemote(
          item,
          {
            ...mergeBase,
            fields: adapters[item.entity].immutable
              ? mergeBase.fields
              : blobs.decodeFields(db, mergeBase.fields),
          },
          identity
        );
      } catch (error) {
        if (regressionBase) saveShadow(item);
        blobs.rememberMissing(db, item.fields);
        // Keep the original merge base until missing bytes/parents are available.
        adapters.folder.inbox(
          db,
          { ...item, _mergeBase: mergeBase, _identity: identity },
          error.message
        );
      }
    } else {
      if (!apply(item)) {
        const reason = db
          .prepare("SELECT reason FROM sync_inbox WHERE item_id=?")
          .get(item.id)?.reason;
        // A user may type before a missing blob or parent arrives. Retain the
        // visible row's original base, even though the server shadow advances.
        adapters.folder.inbox(
          db,
          { ...item, _mergeBase: old },
          reason || "unapplied",
          reason === "conversation_missing" ? [item.fields.conversation_id] : []
        );
      }
      saveShadow(item);
    }
  }
  function acknowledge(op, response, binding) {
    withOrigin(db, "remote", () => {
      if (
        db
          .prepare("SELECT state FROM sync_ops WHERE writer_id=? AND batch_no=?")
          .get(op.writer_id, op.batch_no)?.state === "done"
      )
        return;
      checkBinding(binding);
      const deferred = db.prepare("SELECT raw FROM sync_inbox WHERE reason='awaiting_ack'").all();
      const metadata = parse(op.items, []);
      const requests = parse(op.request_bytes, []);
      if (
        response.results.length !== requests.length ||
        response.results.some((r, i) => r.id !== requests[i].id)
      )
        throw new Error("invalid_push_response");
      if (
        response.results.some(
          (r, i) => ["delete", "withdraw"].includes(requests[i].op) && r.outcome === "applied"
        )
      )
        db.prepare("UPDATE sync_dirty SET held_reason=NULL WHERE held_reason='library_full'").run();
      const forgottenSamples = [];
      response.results.forEach((result, i) => {
        const request = requests[i];
        const meta = metadata[i];
        if (request.op === "withdraw" && ["applied", "equivalent"].includes(result.outcome)) {
          // The server sequences each descendant separately. Pull their
          // authoritative tombstones rather than inventing shadow revisions.
          detachLocal(db, "conversation", request.id);
          return;
        }
        if (
          result.outcome === "rejected" &&
          result.code === "conversation_withdrawn" &&
          chat.entities[request.entity]
        ) {
          // The peer can learn about withdrawal from a late create even
          // before pull. No tombstone will arrive for an unseen message.
          const item = {
            entity: request.entity,
            id: request.id,
            deleted: true,
            withdrawn: true,
            fields: {},
          };
          if (busy(item)) adapters.folder.inbox(db, item, "busy");
          else apply(item);
          return;
        }
        if (result.outcome === "conflict") {
          const latest = shadow(request.entity, request.id);
          const dirty = db
            .prepare("SELECT 1 FROM sync_dirty WHERE entity=? AND item_id=?")
            .get(request.entity, request.id);
          if (!latest.absent && latest.seq > result.server.seq && !dirty) return;
          const server = !latest.absent && latest.seq > result.server.seq ? latest : result.server;
          const item = { ...server, id: request.id, entity: request.entity };
          if (request.origin?.reason === "library_purge" && !item.deleted) {
            saveShadow(item);
            return;
          }
          mergeRemote(item, meta.base, {
            writerId: op.writer_id,
            batchNo: op.batch_no,
          });
          return;
        }
        if (result.outcome === "rejected") {
          const kind =
            request.entity === "folder" && request.op === "delete" && result.code === "folder_graph"
              ? "folder_delete_race"
              : "rejected";
          db.prepare(
            `INSERT INTO sync_decisions(id,kind,item_id,detail,created_at) VALUES (?,?,?,?,?)
             ON CONFLICT(id) DO UPDATE SET kind=excluded.kind,detail=excluded.detail,resolved_at=NULL`
          ).run(
            uuidv5(bound().library_id, `rejected:${request.id}:${result.code}`),
            kind,
            request.id,
            JSON.stringify(result),
            now()
          );
          // The retry marker travels with this generation across a restart. Every
          // freeze uploads its referenced blobs before pushing the replacement.
          const missing = request.entity === "attachment" && result.code === "attachment_missing";
          if (missing)
            db.prepare(
              `UPDATE sync_attachments SET state='local',error=?,upload_url=NULL,
            upload_offset=0,updated_at=CURRENT_TIMESTAMP WHERE hash=?`
            ).run(result.code, meta.local.hash);
          const retry = (result.code === "blob_missing" || missing) && !meta.blobRetry;
          db.prepare(
            "UPDATE sync_dirty SET held_reason=?,blob_retry_generation=? WHERE entity=? AND item_id=? AND generation=?"
          ).run(
            retry ? null : result.code,
            retry ? meta.generation : null,
            meta.entity,
            meta.id,
            meta.generation
          );
          return;
        }
        if (!["applied", "equivalent"].includes(result.outcome))
          throw new Error("invalid_item_outcome");
        const old = shadow(request.entity, request.id);
        const next = { ...old, origin: request.origin, absent: false };
        const freshLifecycle = result.lifecycle_rev >= old.lifecycle_rev;
        if (request.op === "delete" && freshLifecycle) {
          next.fields = {};
          next.field_revs = {};
          next.deleted = true;
        } else if (freshLifecycle) {
          next.fields = { ...old.fields };
          next.field_revs = { ...old.field_revs };
          next.deleted = false;
          next.withdrawn = false;
          for (const field of [...Object.keys(request.set), ...request.clear]) {
            const rev = result.field_revs[field] || 0;
            if (rev < (old.field_revs[field] || 0)) continue;
            if (Object.hasOwn(result.fields || {}, field))
              next.fields[field] = result.fields[field];
            else if (Object.hasOwn(request.set, field)) next.fields[field] = request.set[field];
            else delete next.fields[field];
            next.field_revs[field] = rev;
          }
          // Server-generated fields (e.g. a conflict suffix on a folder name).
          for (const [field, value] of Object.entries(result.fields || {}))
            if ((result.field_revs[field] || 0) >= (old.field_revs[field] || 0)) {
              next.fields[field] = value;
              next.field_revs[field] = result.field_revs[field];
            }
        }
        if (freshLifecycle) next.lifecycle_rev = result.lifecycle_rev;
        // Never certify unseen intervening fields by moving seq past them.
        if (result.prior_seq === old.seq) next.seq = result.seq;
        saveShadow(next);
        if (result.prior_seq === old.seq) rememberSnapshot(db, next);
        if (request.origin?.reason === "library_purge") {
          apply({ ...next, seq: result.seq });
          db.prepare("DELETE FROM sync_dirty WHERE entity='dictation' AND item_id=?").run(
            request.id
          );
          return;
        }
        const dirty = db
          .prepare("SELECT * FROM sync_dirty WHERE entity=? AND item_id=?")
          .get(request.entity, request.id);
        if (
          dirty?.restore_tombstone &&
          request.entity === "message" &&
          request.op === "create" &&
          old.withdrawn
        ) {
          // The pending withdrawal of the placeholder parent retires this id.
          detachLocal(db, request.entity, request.id);
          return;
        }
        if (
          request.op === "delete" &&
          dirty &&
          dirty.generation !== meta.generation &&
          !local(request.entity, request.id).deleted
        ) {
          mergeRemote({ ...next, seq: result.seq }, meta.base, {
            writerId: op.writer_id,
            batchNo: op.batch_no,
          });
          return;
        }
        if (freshLifecycle && !next.deleted && Object.keys(result.fields || {}).length) {
          const current = local(request.entity, request.id);
          const canonical = { ...current.fields };
          for (const [field, value] of Object.entries(result.fields)) {
            // Apply a canonical rename during flight only if that field itself
            // still equals the frozen local value. Other typing stays intact.
            if (equal(current.fields[field], meta.local[field])) canonical[field] = value;
          }
          if (!equal(canonical, current.fields))
            apply({ ...next, fields: blobs.encodeFields(db, canonical) });
        }
        if (request.entity === "folder" && request.op === "delete")
          db.prepare(
            "UPDATE sync_decisions SET resolved_at=? WHERE kind='folder_delete_race' AND item_id=?"
          ).run(now(), request.id);
        if (
          dirty?.generation === meta.generation &&
          !meta.releaseParent &&
          !meta.deferPointer &&
          !(meta.intendedDeleted && request.op !== "delete")
        ) {
          if (request.op === "delete") apply({ ...next, seq: result.seq }, meta.base.fields);
          else if (freshLifecycle) {
            const current = local(request.entity, request.id);
            const canonical = { ...current.fields, ...(result.fields || {}) };
            if (Object.keys(result.fields || {}).length)
              apply({ ...next, fields: blobs.encodeFields(db, canonical) });
          }
          db.prepare("DELETE FROM sync_dirty WHERE entity=? AND item_id=? AND generation=?").run(
            request.entity,
            request.id,
            meta.generation
          );
        }
        const personId = request.set?.person_id || next.fields?.person_id;
        if (
          request.entity === "voice_sample" &&
          request.op !== "delete" &&
          next.lifecycle_rev > 0 &&
          !next.deleted &&
          personForgotten(personId)
        )
          forgottenSamples.push({ id: request.id, personId });
      });
      db.prepare("UPDATE sync_ops SET state='done',outcome=? WHERE writer_id=? AND batch_no=?").run(
        JSON.stringify(response),
        op.writer_id,
        op.batch_no
      );
      for (const sample of forgottenSamples)
        queueForgottenSampleTombstone(sample.id, binding.library_id);
      // Forget during this receipt runs while the row is still sent, so it
      // leaves the bytes alone. Redact them now that the receipt is durable.
      for (const personId of forgottenPeopleInBatch(requests, metadata))
        scrubForgottenVoice(db, personId);
      if (bound().writer_id === op.writer_id)
        db.prepare("UPDATE sync_binding SET next_batch_no=MAX(next_batch_no,?)").run(
          op.batch_no + 1
        );
      for (const { raw } of deferred) {
        const item = parse(raw);
        db.prepare("DELETE FROM sync_inbox WHERE item_id=? AND reason='awaiting_ack'").run(item.id);
        processRemote(item);
      }
      retryInbox();
    });
  }
  function repairFolderDeletes() {
    const parents = db
      .prepare(
        "SELECT DISTINCT item_id FROM sync_decisions WHERE kind='folder_delete_race' AND resolved_at IS NULL"
      )
      .all();
    for (const parent of parents) {
      const pending = db
        .prepare("SELECT deleted FROM sync_dirty WHERE entity='folder' AND item_id=?")
        .get(parent.item_id);
      // A teamspace departure must leave its local children alone.
      if (
        !pending?.deleted ||
        db
          .prepare(
            "SELECT 1 FROM sync_membership WHERE entity='folder' AND item_id=? AND local_id<0"
          )
          .get(parent.item_id)
      )
        continue;
      for (const row of db
        .prepare("SELECT * FROM sync_shadow WHERE entity='folder' AND deleted=0")
        .all()) {
        const fields = parse(row.fields);
        if (fields.parent_id !== parent.item_id) continue;
        // User departures and existing child deletes keep their own journal entries.
        if (
          db
            .prepare("SELECT 1 FROM sync_evicted WHERE entity='folder' AND item_id=?")
            .get(row.item_id) ||
          db
            .prepare("SELECT 1 FROM sync_dirty WHERE entity='folder' AND item_id=? AND deleted=1")
            .get(row.item_id)
        )
          continue;
        const child = adapters.folder.readRow(db, row.item_id);
        if (
          child &&
          !child.deleted_at &&
          adapters.folder.toFields(db, child).parent_id !== parent.item_id
        ) {
          db.prepare("INSERT OR IGNORE INTO sync_dirty(entity,item_id) VALUES ('folder',?)").run(
            row.item_id
          );
          continue;
        }
        const item = {
          id: row.item_id,
          entity: "folder",
          seq: row.seq,
          lifecycle_rev: row.lifecycle_rev,
          fields,
          field_revs: parse(row.field_revs),
          deleted: false,
        };
        withOrigin(db, "merge", () => {
          if (!adapters.folder.readRow(db, item.id)) {
            const rootFields = { ...fields };
            delete rootFields.parent_id;
            if (!apply({ ...item, fields: rootFields })) return;
          }
          if (apply({ ...item, deleted: true, fields: {} })) markDirty(db, "folder", item.id, true);
        });
      }
    }
  }
  function retryInbox() {
    repairFolderDeletes();
    const pending = pendingItems();
    // Bounded passes resolve child-before-parent delivery without spinning on bad rows.
    const count = db.prepare("SELECT COUNT(*) AS n FROM sync_inbox").get().n;
    for (let pass = 0; pass <= count; pass++) {
      let progress = false;
      for (const row of db.prepare("SELECT * FROM sync_inbox ORDER BY item_id").all()) {
        if (pending.has(row.item_id) || !adapters[row.entity]) continue;
        let item = parse(row.raw);
        if (busy(item)) {
          if (row.reason !== "busy") adapters.folder.inbox(db, item, "busy");
          continue;
        }
        if (row.reason === "busy" && item.seq == null) {
          if (apply(item)) progress = true;
          continue;
        }
        if (row.reason === "awaiting_ack" || (row.reason === "busy" && !item._mergeBase)) {
          db.prepare("DELETE FROM sync_inbox WHERE item_id=?").run(item.id);
          processRemote(item, pending);
          progress = true;
          continue;
        }
        const latest = shadow(item.entity, item.id);
        if (
          row.reason === "recording_in_progress" &&
          editions.live(db, editions.owned(db, item.id)?.id)
        )
          continue;
        if (!latest.absent && latest.seq >= item.seq)
          item = { ...item, ...latest, _mergeBase: visibleBase(latest, item) };
        if (item._mergeBase) {
          try {
            const base = item._mergeBase;
            mergeRemote(
              item,
              {
                ...base,
                fields: adapters[item.entity]?.immutable
                  ? base.fields
                  : blobs.decodeFields(db, base.fields),
              },
              item._identity || { writerId: bound().writer_id, pullSeq: item.seq }
            );
            if (!db.prepare("SELECT 1 FROM sync_inbox WHERE item_id=?").get(item.id))
              progress = true;
          } catch {
            /* still missing data; keep raw bytes and base */
          }
        } else if (apply(item)) progress = true;
      }
      if (!progress) break;
    }
    adapters.folder.resolveDeferred(database, bound());
  }
  async function sendFrozen(op) {
    const b = bound();
    const refusal = parse(op.outcome);
    if (refusal.status === "writer_too_old" && refusal.writerVersion >= writerVersion)
      return { status: "writer_too_old" };
    const items = parse(op.request_bytes, []);
    if (!canPushChats && items.some((item) => chat.entities[item.entity])) {
      // A restored backend can predate chats. Archive the entire immutable
      // batch and rebuild authorized generations under a new writer.
      withOrigin(db, "maintenance", () => {
        db.prepare(
          "UPDATE sync_ops SET state='done',outcome=? WHERE writer_id=? AND batch_no=?"
        ).run(JSON.stringify({ status: "backend_too_old" }), op.writer_id, op.batch_no);
        resetWriter();
        updateChatHolds();
        retryInbox();
      });
      await rememberWriter();
      return { status: "ok", refused: "backend_too_old" };
    }
    let uploaded;
    try {
      // Never alter an ambiguous request. Its exact replay retrieves the
      // receipt, including a possible attachment_missing outcome.
      if (
        op.state !== "sent" &&
        items.some((item) => item.entity === "attachment" && item.op !== "delete")
      ) {
        const hashes = parse(op.items)
          .filter((m) => m.entity === "attachment" && !m.intendedDeleted)
          .map((m) => m.local.hash);
        if (!canSyncAttachments) return { status: "upgrade_needed" };
        const transfer = await attachments.uploadPending({
          db,
          transport,
          epoch: b.epoch,
          hashes,
          checkBinding: () => checkBinding(b),
        });
        checkBinding(b);
        if (["moved_or_frozen", "stale_epoch"].includes(transfer.status))
          return handleRefusal(op, transfer);
        if (transfer.status !== "ok")
          throw Object.assign(new Error(transfer.status), { attachmentHash: transfer.hash });
      }
      uploaded =
        op.state === "sent"
          ? { status: "ok" }
          : await blobs.uploadFields({
              db,
              transport,
              epoch: b.epoch,
              items,
              checkBinding: () => checkBinding(b),
            });
      checkBinding(b);
    } catch (error) {
      checkBinding(b);
      if (!error.blobHash && !error.attachmentHash) throw error;
      withOrigin(db, "remote", () => {
        const metadata = parse(op.items);
        for (const [i, item] of items.entries()) {
          if (
            error.attachmentHash
              ? item.entity !== "attachment" || metadata[i].local.hash !== error.attachmentHash
              : !Object.values(item.set || {}).some(
                  (value) => blobs.isBlob(value) && value.$blob === error.blobHash
                )
          )
            continue;
          const generation = metadata[i].generation;
          db.prepare(
            "UPDATE sync_dirty SET held_reason=? WHERE entity=? AND item_id=? AND generation=?"
          ).run(error.message, item.entity, item.id, generation);
        }
        db.prepare(
          "UPDATE sync_ops SET state='done',outcome=? WHERE writer_id=? AND batch_no=?"
        ).run(JSON.stringify({ status: error.message }), op.writer_id, op.batch_no);
        resetWriter();
        retryInbox();
      });
      await rememberWriter();
      return { status: "ok", refused: error.message };
    }
    if (uploaded.status !== "ok") return handleRefusal(op, uploaded);
    db.prepare("UPDATE sync_ops SET state='sent' WHERE writer_id=? AND batch_no=?").run(
      op.writer_id,
      op.batch_no
    );
    const response = await transport.push({
      epoch: b.epoch,
      writerId: op.writer_id,
      writerVersion,
      batchNo: op.batch_no,
      requestHash: op.request_hash,
      items,
    });
    checkBinding(b);
    if (response.status === "ok") {
      acknowledge(op, response, b);
      lastStatus = "ok";
      return response;
    }
    return handleRefusal(op, response);
  }
  async function handleRefusal(op, response) {
    const code = response.status;
    lastStatus = code;
    if (code === "stale_epoch" || (code === "moved_or_frozen" && response.state === "moved"))
      return hello(true);
    const key = [op.writer_id, op.batch_no];
    if (code === "writer_too_old" || code === "moved_or_frozen") {
      db.prepare("UPDATE sync_ops SET outcome=? WHERE writer_id=? AND batch_no=?").run(
        JSON.stringify({ ...response, moved_to: undefined, writerVersion }),
        ...key
      );
      return response;
    }
    const partition = code === "too_large" || code === "invalid_request";
    if (
      code !== "library_full" &&
      !partition &&
      !["batch_hash_mismatch", "batch_too_old", "batch_out_of_order"].includes(code)
    )
      throw new Error("invalid_batch_status");
    const metadata = parse(op.items);
    withOrigin(db, "remote", () => {
      db.prepare("UPDATE sync_ops SET state='done',outcome=? WHERE writer_id=? AND batch_no=?").run(
        JSON.stringify(response),
        ...key
      );
      if (code === "library_full") {
        const requests = parse(op.request_bytes);
        const hold = db.prepare(
          "UPDATE sync_dirty SET held_reason=? WHERE entity=? AND item_id=? AND generation=?"
        );
        metadata.forEach((item, i) => {
          if (!["delete", "withdraw"].includes(requests[i].op))
            hold.run(code, item.entity, item.id, item.generation);
        });
        retryInbox();
        resetWriter();
        return;
      }
      const singleton = metadata.length === 1;
      if (code === "invalid_request" || (partition && singleton)) {
        const itemId = singleton ? metadata[0].id : "";
        db.prepare(
          "INSERT INTO sync_decisions(id,kind,item_id,detail,created_at) VALUES (?,?,?,?,?)"
        ).run(
          uuidv5(bound().library_id, `refused:${key.join(":")}`),
          code,
          itemId,
          JSON.stringify({ ...response, writer_id: op.writer_id, batch_no: op.batch_no }),
          now()
        );
      }
      // Replay can advance a generation during a merge. A refusal still holds
      // the rejected local edit unless the user edited it while it was in flight.
      const item = metadata[0];
      const hold =
        partition &&
        singleton &&
        item.generation ===
          db
            .prepare("SELECT generation FROM sync_dirty WHERE entity=? AND item_id=?")
            .get(item.entity, item.id)?.generation;
      retryInbox();
      if (hold) {
        db.prepare("UPDATE sync_dirty SET held_reason=? WHERE entity=? AND item_id=?").run(
          code,
          item.entity,
          item.id
        );
      } else if (partition && !singleton) {
        const width = code === "invalid_request" ? 1 : Math.ceil(metadata.length / 2);
        metadata.forEach((m, index) => {
          db.prepare("UPDATE sync_dirty SET retry_group=? WHERE entity=? AND item_id=?").run(
            `${key.join(":")}:${Math.floor(index / width)}`,
            m.entity,
            m.id
          );
        });
      }
      // Refusals consume no server sequence number. Use a new writer so the
      // next legal batch is 1 and the exact abandoned bytes remain auditable.
      resetWriter();
    });
    await rememberWriter();
    return { status: "ok", refused: code };
  }
  function externalKey() {
    if (writerIdKey) return writerIdKey;
    const filename = db.name;
    let inode = "memory";
    if (filename && filename !== ":memory:") inode = fs.statSync(filename).ino;
    return `${path.resolve(filename || ":memory:")}:${inode}`;
  }
  function resetWriter(epoch = bound().epoch) {
    db.prepare("UPDATE sync_binding SET epoch=?,writer_id=?,next_batch_no=1").run(epoch, uuid());
    operationBinding = bound();
  }
  async function rememberWriter() {
    if (writerIdStore) await writerIdStore.set(externalKey(), bound().writer_id);
    checkBinding();
  }
  async function sharedCursor(epoch, b) {
    const checkpoints = db
      .prepare("SELECT seq,chain FROM sync_history WHERE chain IS NOT NULL ORDER BY seq")
      .all();
    let low = 0,
      high = checkpoints.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      const { seq, chain } = checkpoints[mid];
      const reply = await transport.hello(epoch, { writer_version: writerVersion }, seq, chain);
      checkBinding(b);
      if (reply.status !== "ok") return reply;
      if (reply.library_id !== b.library_id || reply.instance_id !== b.instance_id)
        return { status: "identity_mismatch" };
      if (reply.state === "moved") return moved(b, reply);
      if (reply.epoch !== epoch) return { status: "stale_epoch" };
      if (reply.cursor_ok) low = mid + 1;
      else high = mid;
    }
    return { status: "ok", cursor: checkpoints[low - 1]?.seq ?? 0 };
  }
  async function reconcileRaw({ regression = false, epoch = bound().epoch } = {}) {
    const b = bound();
    const listed = await inventory.readInventory({ transport, epoch });
    checkBinding(b);
    if (listed.status !== "ok") return listed;
    const remote = await inventory.readAllItems({ transport, epoch });
    checkBinding(b);
    if (remote.status !== "ok") return remote;
    const common = regression ? await sharedCursor(epoch, b) : null;
    if (common && common.status !== "ok") return common;
    let repushed = 0;
    withOrigin(db, "remote", () => {
      checkBinding(b);
      const bases = new Map();
      if (regression) {
        db.prepare("DELETE FROM sync_inbox").run();
        db.prepare("DELETE FROM sync_history WHERE seq>?").run(common.cursor);
        db.prepare(
          `DELETE FROM sync_shadow WHERE NOT EXISTS (
          SELECT 1 FROM sync_membership m WHERE m.entity=sync_shadow.entity AND m.item_id=sync_shadow.item_id)`
        ).run();
        db.prepare("UPDATE sync_ops SET state='done',outcome=? WHERE state<>'done'").run(
          JSON.stringify({ status: "server_regression_rebased" })
        );
      }
      const members = db
        .prepare("SELECT * FROM sync_membership WHERE library_id=?")
        .all(b.library_id);
      for (const member of members) {
        const old = shadow(member.entity, member.item_id);
        if (old.absent) continue;
        if (
          member.entity === "conversation" &&
          db
            .prepare(
              "SELECT 1 FROM sync_dirty WHERE entity='conversation' AND item_id=? AND withdraw"
            )
            .get(member.item_id)
        )
          continue;
        const item = remote.items.get(member.item_id);
        if (!item) {
          const current = local(member.entity, member.item_id);
          if (regression && current.deleted) {
            db.prepare("DELETE FROM sync_dirty WHERE entity=? AND item_id=?").run(
              member.entity,
              member.item_id
            );
            db.prepare(
              "INSERT OR IGNORE INTO sync_cancelled_creates(entity,item_id) VALUES (?,?)"
            ).run(member.entity, member.item_id);
            saveShadow({
              ...old,
              seq: 0,
              lifecycle_rev: 0,
              fields: {},
              field_revs: {},
              deleted: true,
            });
            continue;
          }
          saveShadow({ ...old, seq: 0, lifecycle_rev: 0, field_revs: {} });
          markDirty(db, member.entity, member.item_id, current.deleted);
          repushed++;
        } else if (regression && item.entity === member.entity) {
          const prior = db
            .prepare("SELECT snapshot FROM sync_history WHERE item_id=? ORDER BY seq DESC LIMIT 1")
            .get(item.id);
          const base = prior ? parse(prior.snapshot) : { ...old, fields: { ...old.fields } };
          base.verifiedCursor = common.cursor;
          // A field revision inside the verified prefix also witnesses its
          // value, even if paging skipped that particular item snapshot.
          for (const field of adapters[member.entity].FIELDS) {
            let witness;
            if ((old.field_revs[field] ?? old.lifecycle_rev) <= common.cursor && !old.deleted)
              witness = old;
            else if (
              (item.field_revs[field] ?? item.lifecycle_rev) <= common.cursor &&
              !item.deleted
            )
              witness = item;
            if (!witness && equal(old.fields[field], item.fields[field])) {
              // A peer replayed the acknowledged value on the restored timeline.
              // This is the value under the offline edit. Its old revision is unverified.
              if (Object.hasOwn(old.fields, field)) base.fields[field] = old.fields[field];
              else delete base.fields[field];
              if (base.field_revs) delete base.field_revs[field];
              continue;
            }
            if (!witness) {
              if (!prior && !equal(old.fields[field], item.fields[field]))
                (base.unprovenFields ??= []).push(field);
              continue;
            }
            base.field_revs = { ...base.field_revs, [field]: witness.field_revs[field] ?? 0 };
            if (Object.hasOwn(witness.fields, field)) base.fields[field] = witness.fields[field];
            else delete base.fields[field];
          }
          bases.set(item.id, base);
          if (inventory.contentHash(old) !== inventory.contentHash(item)) {
            db.prepare(
              "INSERT OR IGNORE INTO sync_decisions(id,kind,item_id,detail,created_at) VALUES (?,'server_regression',?,?,?)"
            ).run(
              uuidv5(
                b.library_id,
                `regression:${item.id}:${inventory.contentHash(old)}:${inventory.contentHash(item)}`
              ),
              item.id,
              JSON.stringify({ acknowledged: old, server: item }),
              now()
            );
          }
        }
      }
      const pending = pendingItems();
      for (const item of remote.items.values()) {
        processRemote(item, pending, bases.get(item.id));
        rememberSnapshot(db, item, item.seq === remote.cursor ? remote.chain : null);
      }
      redactForgottenSamples(remote.items.values());
      db.prepare("UPDATE sync_binding SET cursor=?,chain=?").run(remote.cursor, remote.chain);
      retryInbox();
      if (regression) resetWriter(epoch);
      else if (epoch !== b.epoch) {
        db.prepare("UPDATE sync_binding SET epoch=?").run(epoch);
        operationBinding = bound();
      }
    });
    if (regression) await rememberWriter();
    checkBinding();
    lastStatus = "ok";
    return { status: "ok", as_of: listed.asOf, repushed, serverItems: remote.items.size };
  }
  async function initialize() {
    if (!writerIdStore) return { status: "ok" };
    const b = bound();
    const stored = await writerIdStore.get(externalKey());
    checkBinding(b);
    const hasHistory = !!existing || b.next_batch_no > 1 || b.cursor > 0 || !!frozen();
    if (stored !== b.writer_id && (stored != null || hasHistory)) {
      // A clone may also be looking at a restored server. Settle that timeline
      // before consulting an old receipt or releasing any parked snapshot.
      const handshake = await hello();
      checkBinding();
      if (handshake.status !== "ok" || bound().writer_id !== b.writer_id) return handshake;
      const op = frozen();
      if (op) {
        const result = await sendFrozen(op);
        checkBinding();
        if (result.status !== "ok") return result;
      }
      if (bound().writer_id === b.writer_id) resetWriter();
      await rememberWriter();
      checkBinding();
      return reconcileRaw();
    }
    await writerIdStore.set(externalKey(), b.writer_id);
    return { status: "ok" };
  }
  async function ready() {
    checkBinding();
    if (initializedGeneration === operationBinding.generation) return { status: "ok" };
    const response = await initialize();
    checkBinding();
    if (response.status === "ok") initializedGeneration = operationBinding.generation;
    return response;
  }
  // An intervening write can leave a hole in our chain before an acknowledged
  // snapshot. Compare that tail on the wire before trusting its sequence
  // numbers. This read does not apply items or advance the pull cursor.
  async function verifyAcknowledgedTail(b, epoch, witnesses) {
    const missing = new Map(witnesses.map((row) => [row.item_id, row]));
    const acknowledged = new Map(witnesses.map((row) => [row.known_seq, row.item_id]));
    let cursor = witnesses[0].known_seq - 1;
    while (missing.size) {
      const page = await transport.pull({
        epoch,
        cursor,
        maxItems: maxPullItems,
        maxBytes: maxPullBytes,
      });
      checkBinding(b);
      if (page.status !== "ok") return page;
      for (const item of page.items) {
        // A restored library may assign our sequence to another item.
        if (acknowledged.has(item.seq) && acknowledged.get(item.seq) !== item.id)
          return { status: "ok", verified: false };
        const expected = missing.get(item.id);
        if (!expected) continue;
        if (!matchesAcknowledgement(item, expected)) return { status: "ok", verified: false };
        missing.delete(item.id);
      }
      if (!page.more || page.next_cursor <= cursor) break;
      cursor = page.next_cursor;
    }
    return { status: "ok", verified: !missing.size };
  }
  function matchesAcknowledgement(item, expected) {
    if (item.seq < expected.known_seq || item.entity !== expected.entity) return false;
    if (item.deleted && item.lifecycle_rev > expected.known_seq) return true;
    if (item.deleted !== !!expected.deleted || item.lifecycle_rev !== expected.lifecycle_rev)
      return false;
    const fields = parse(expected.fields);
    const revs = parse(expected.field_revs);
    if (item.seq === expected.seq)
      return equal(item.fields, fields) && equal(item.field_revs, revs);
    // A normal later write can replace a field. A revision that moved
    // backwards, or different bytes at the same revision, proves a fork.
    return Object.entries(revs).every(
      ([key, rev]) =>
        item.field_revs[key] > rev ||
        (item.field_revs[key] === rev && equal(item.fields[key], fields[key]))
    );
  }
  async function adoptPolicy({ policy = {}, policy_rev: rev = null }) {
    const b = bound();
    if (b.policy_rev === rev && equal(parse(b.policy), policy)) return;
    withOrigin(db, "maintenance", () => {
      storePolicy(db, b, policy, rev);
      const op = frozen();
      // A failed mixed push may already have committed. Never resend a
      // now-forbidden request. Rebuild outstanding work under a fresh writer
      // and let the normal pull/merge settle any ambiguous receipt.
      const forbidden = (item) => {
        if (item.entity === "voice_sample")
          return !voiceSamplesEnabled({ ...b, policy: JSON.stringify(policy) });
        if (item.entity !== "dictation") return false;
        const purge = item.origin?.reason === "library_purge";
        return policy.dictation_history === false ? !purge : purge;
      };
      if (op && parse(op.request_bytes).some(forbidden)) {
        db.prepare("UPDATE sync_ops SET state='done',outcome=? WHERE state<>'done'").run(
          JSON.stringify({ status: "policy_changed" })
        );
        resetWriter();
      }
    });
    if (b.writer_id !== bound().writer_id) await rememberWriter();
  }
  async function setPolicy(change) {
    if (typeof change?.dictation_history !== "boolean") return { status: "invalid_request" };
    if (bound().policy_rev == null) {
      const response = await hello();
      if (response.status !== "ok") return response;
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const b = bound();
      if (b.policy_rev == null) return { status: "upgrade_needed" };
      const response = await transport.setPolicy({
        epoch: b.epoch,
        expectedRev: b.policy_rev,
        policy: { ...parse(b.policy), dictation_history: change.dictation_history },
      });
      checkBinding(b);
      if (!["ok", "conflict"].includes(response.status)) return response;
      await adoptPolicy(response);
      checkBinding();
      if (historyEnabled(bound()) === change.dictation_history)
        return { ...response, status: "ok" };
      if (attempt === 1 || response.status !== "conflict") return response;
    }
  }
  function purgeHistory({ deviceId, policyRev } = {}) {
    const b = bound();
    if (b.policy_rev == null) return { status: "upgrade_needed" };
    if (b.device_id !== deviceId || b.policy_rev !== policyRev || historyEnabled(b))
      return { status: "conflict" };
    db.prepare("UPDATE sync_binding SET purge_history=1").run();
    return { status: "ok" };
  }
  function moved(b, reply) {
    // A purged source still serves the pointer, but no longer has our chain.
    // Never treat that as a restore or put other devices' codes in the journal.
    movedGeneration = b.generation;
    lastStatus = "moved";
    const target = reply.moved_to;
    return {
      status: "moved",
      moved_to: target && {
        ...target,
        invites: { [b.device_id]: target.invites?.[b.device_id] },
      },
    };
  }
  async function hello(forceReconcile = false) {
    const b = bound();
    // A verified chain authenticates its entire prefix. A push can have
    // extended that prefix even when the Mac has not yet pulled its receipt.
    const checkpoint = db
      .prepare(
        "SELECT seq,chain FROM sync_history WHERE seq>? AND chain IS NOT NULL ORDER BY seq DESC LIMIT 1"
      )
      .get(b.cursor);
    const response = await transport.hello(
      b.epoch,
      { writer_version: writerVersion },
      checkpoint?.seq ?? b.cursor,
      checkpoint?.chain ?? b.chain
    );
    if (response.status !== "ok") return response;
    checkBinding(b);
    if (response.library_id !== b.library_id || response.instance_id !== b.instance_id)
      return { status: "identity_mismatch" };
    if (response.state === "moved") return moved(b, response);
    movedGeneration = undefined;
    canPushChats = response.schema_version >= 11; // 0011_chats
    canSyncAttachments = response.schema_version >= attachments.ATTACHMENTS_SCHEMA_VERSION;
    const provedThrough = checkpoint?.seq ?? b.cursor;
    const witnesses = db
      .prepare(
        "SELECT item_id,seq,known_seq,entity,deleted,fields,field_revs,lifecycle_rev FROM sync_shadow WHERE known_seq>? ORDER BY known_seq"
      )
      .all(provedThrough);
    let regression =
      response.cursor_ok !== true ||
      response.last_seq < (witnesses.at(-1)?.known_seq ?? provedThrough);
    if (!regression && witnesses.length) {
      const verified = await verifyAcknowledgedTail(b, response.epoch, witnesses);
      if (verified.status !== "ok") return verified;
      regression = !verified.verified;
    }
    await adoptPolicy(response);
    checkBinding();
    if (forceReconcile || response.epoch !== b.epoch || regression) {
      const reconciled = await reconcileRaw({
        regression,
        epoch: response.epoch,
      });
      if (reconciled.status !== "ok") return reconciled;
      return { ...response, reconciled };
    }
    return response;
  }
  const networkSafe = async (fn) => {
    try {
      return await fn();
    } catch (error) {
      if (bound()?.state === "suspended") return inactiveStatus(bound());
      if (error.code === "binding_changed") return { status: error.code };
      if (error.code === "network") {
        lastStatus = "network";
        return { status: "network" };
      }
      throw error;
    }
  };
  function releaseIncompleteUploads() {
    db.prepare(
      "UPDATE sync_dirty SET held_reason=NULL WHERE held_reason='blob_upload_incomplete'"
    ).run();
    // Once per run: uploadPending re-holds a file whose hold hasn't expired
    // without contacting the server, and retries one whose hold has.
    db.prepare(
      `UPDATE sync_dirty SET held_reason=NULL WHERE entity='attachment'
      AND held_reason IN ('library_full','413','429')`
    ).run();
  }
  async function pushOnce() {
    const initialized = await ready();
    checkBinding();
    if (initialized.status !== "ok") return initialized;
    const handshake = await hello();
    checkBinding();
    if (handshake.status !== "ok") return handshake;
    if (bound().purge_history) return { status: "quiet" };
    withOrigin(db, "remote", retryInbox);
    const op = freeze();
    return op ? sendFrozen(op) : { status: "quiet" };
  }
  async function pullOnce() {
    const initialized = await ready();
    checkBinding();
    if (!["ok", "writer_too_old", "moved_or_frozen"].includes(initialized.status))
      return initialized;
    const handshake = await hello();
    checkBinding();
    if (handshake.status !== "ok") return handshake;
    const readPage = (binding) =>
      transport.pull({
        epoch: binding.epoch,
        cursor: binding.cursor,
        maxItems: maxPullItems,
        maxBytes: maxPullBytes,
      });
    let b = bound();
    let page = await readPage(b);
    checkBinding(b);
    if (page.status !== "ok") return page;
    // A backup can be restored after hello, before this page's snapshot.
    // Never persist a stale cursor or the missing chain at that cursor.
    if (
      page.last_seq < handshake.last_seq ||
      (page.next_cursor === b.cursor && page.next_chain !== b.chain)
    ) {
      const repaired = await hello(true);
      checkBinding();
      if (repaired.status !== "ok") return repaired;
      b = bound();
      page = await readPage(b);
      checkBinding(b);
      if (page.status !== "ok") return page;
    }
    if (
      page.next_cursor < b.cursor ||
      page.next_cursor > page.last_seq ||
      (page.next_cursor === b.cursor && (page.more || page.next_chain !== b.chain))
    )
      throw new Error("invalid_pull_cursor");
    withOrigin(db, "remote", () => {
      checkBinding(b);
      const pending = pendingItems();
      if (page.items.some((item) => item.deleted))
        db.prepare("UPDATE sync_dirty SET held_reason=NULL WHERE held_reason='library_full'").run();
      for (const item of page.items) {
        processRemote(item, pending);
        rememberSnapshot(db, item, item.seq === page.next_cursor ? page.next_chain : null);
      }
      redactForgottenSamples(page.items);
      db.prepare("UPDATE sync_binding SET cursor=?,chain=?").run(page.next_cursor, page.next_chain);
      retryInbox();
    });
    const fetched = await blobs.fetchMissing({
      db,
      transport,
      epoch: b.epoch,
      maxBytes: maxBlobBytes,
      checkBinding: () => checkBinding(b),
    });
    withOrigin(db, "remote", () => {
      checkBinding(b);
      retryInbox();
      if (b.purge_history && !page.more && fetched.status === "ok" && !fetched.more) queuePurge(db);
    });
    if (b.purge_history && fetched.status !== "ok") return fetched;
    lastStatus = page.items.length || fetched.downloaded ? "ok" : "quiet";
    return { ...page, blobs: fetched };
  }
  async function syncUntilQuiet({ maxRounds = 50 } = {}) {
    releaseIncompleteUploads();
    for (let round = 0; round < maxRounds; round++) {
      const push = await pushOnce();
      const blocked = ["moved_or_frozen", "writer_too_old"].includes(push.status);
      if (!blocked && !["ok", "quiet"].includes(push.status)) return push;
      const pull = await pullOnce();
      checkBinding();
      if (pull.status !== "ok") return pull;
      const s = status();
      if (blocked && !pull.more && !pull.blobs?.more) return push;
      if (!s.pending && !pull.more && !pull.blobs?.more) {
        if (s.inbox && push.status === "quiet" && !pull.items.length) {
          lastStatus = "inbox_pending";
          return {
            status: lastStatus,
            rounds: round + 1,
            inbox: s.inbox,
            inboxReasons: s.inboxReasons,
          };
        }
        if (!s.inbox && s.dirty === s.held) {
          // The service schedules background transfers and GC. Standalone
          // engines can opt into one bounded download pass per invocation.
          if (canSyncAttachments && maxAttachmentBytes > 0) {
            const b = bound();
            await attachments.downloadPending({
              db,
              transport,
              epoch: b.epoch,
              checkBinding: () => checkBinding(b),
              maxBytes: maxAttachmentBytes,
            });
            checkBinding(b);
          }
          if (s.held > s.policyPaused) {
            lastStatus = s.heldReasons.library_full ? "library_full" : "outbound_held";
            return {
              status: lastStatus,
              rounds: round + 1,
              held: s.held,
              heldReasons: s.heldReasons,
            };
          }
          lastStatus = "quiet";
          return { status: lastStatus, rounds: round + 1, inbox: 0 };
        }
      }
    }
    return { status: "max_rounds", ...status() };
  }
  function status() {
    const op = frozen();
    const refusal = parse(op?.outcome);
    const binding = bound();
    const suspended = binding?.state === "suspended";
    const blocked =
      !suspended &&
      (refusal.status === "moved_or_frozen" ||
        (refusal.status === "writer_too_old" && refusal.writerVersion >= writerVersion));
    const heldReasons = Object.fromEntries(
      db
        .prepare(
          "SELECT held_reason,COUNT(*) AS n FROM sync_dirty WHERE held_reason IS NOT NULL GROUP BY held_reason"
        )
        .all()
        .map((row) => [row.held_reason, row.n])
    );
    const inboxReasons = Object.fromEntries(
      db
        .prepare("SELECT reason,COUNT(*) AS n FROM sync_inbox GROUP BY reason")
        .all()
        .map(({ reason, n }) => [reason, n])
    );
    const inbox = Object.values(inboxReasons).reduce((total, n) => total + n, 0);
    return {
      state:
        binding && movedGeneration === binding.generation
          ? "moved"
          : blocked
            ? refusal.status === "writer_too_old"
              ? "update_required"
              : "library_frozen"
            : binding?.state || "unbound",
      reason: binding?.reason,
      blocked: blocked ? parse(op.items).length : 0,
      blockedReason: blocked ? refusal.status : null,
      held: Object.values(heldReasons).reduce((total, n) => total + n, 0),
      heldReasons,
      policyPaused: heldReasons.policy_paused || 0,
      purgingHistory:
        !!binding?.purge_history ||
        !!db.prepare("SELECT 1 FROM sync_dirty WHERE purge LIMIT 1").get(),
      binding,
      dirty: db.prepare("SELECT COUNT(*) AS n FROM sync_dirty").get().n,
      pending: db.prepare("SELECT COUNT(*) AS n FROM sync_ops WHERE state<>'done'").get().n,
      inbox,
      inboxReasons,
      decisions: db
        .prepare("SELECT COUNT(*) AS n FROM sync_decisions WHERE resolved_at IS NULL")
        .get().n,
      lastStatus: suspended
        ? "suspended"
        : lastStatus === "quiet" && inbox
          ? "inbox_pending"
          : lastStatus,
    };
  }
  function importLocal(imports = {}) {
    return withOrigin(db, "maintenance", () => {
      const binding = bound();
      if (binding.state !== "active") throw new Error("active_binding_required");
      let count = 0;
      for (const [entity, adapter] of Object.entries(importable))
        for (const id of (adapter.table && imports[adapter.plural]) || []) {
          const { column } = adapter;
          const table = chat.entities[entity] ? `(${chat.chatRows(entity)})` : adapter.table;
          const row =
            typeof id === "number"
              ? db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(id)
              : db.prepare(`SELECT * FROM ${table} WHERE ${column}=?`).get(id);
          if (!row) throw new Error("import_row_not_found");
          if (
            entity === "message" &&
            !adapters.conversation.readRow(db, row.client_conversation_id)
          )
            throw new Error("conversation_missing");
          if (account.entities[entity]) {
            if (
              row.account_id !== binding.account_id ||
              (row.account_id == null && row.legacy_unattributed && !account.legacyOwned(db)) ||
              row.deleted_at ||
              (row.is_builtin && !row.builtin_edited)
            )
              throw new Error("outside_bound_account");
            const existing = db
              .prepare(
                "SELECT item_id,library_id FROM sync_membership WHERE entity=? AND local_id=?"
              )
              .get(entity, row.id);
            if (existing && existing.library_id !== binding.library_id)
              throw new Error("row_belongs_to_another_library");
            // Old editor rows may predate the client-id backfill.
            if (!row[column] && !adapter.key && !row.is_builtin)
              db.prepare(`UPDATE ${adapter.table} SET ${column}=? WHERE id=?`).run(uuid(), row.id);
            const itemId =
              existing?.item_id || account.itemIdentity(db, entity, row.id, binding.library_id);
            if (
              db
                .prepare("SELECT 1 FROM sync_evicted WHERE entity=? AND item_id=?")
                .get(entity, itemId)
            )
              continue;
            const other = db
              .prepare("SELECT local_id FROM sync_membership WHERE entity=? AND item_id=?")
              .get(entity, itemId);
            if (other && other.local_id !== row.id) continue;
            addMembership(db, entity, row.id, itemId, binding.library_id);
            markDirty(db, entity, itemId);
            if (entity === "conversation" && !imports.messages) {
              for (const message of db
                .prepare("SELECT * FROM agent_messages WHERE conversation_id=?")
                .all(row.id)) {
                addMembership(
                  db,
                  "message",
                  message.id,
                  message.client_message_id,
                  binding.library_id
                );
                markDirty(db, "message", message.client_message_id);
                count++;
              }
            }
            count++;
            continue;
          }
          if (row.space_id !== binding.space_id || !eligibleSpace(db, binding, row.space_id))
            throw new Error("outside_bound_space");
          const identity = row[column] ?? uuid();
          if (row[column] == null)
            db.prepare(`UPDATE ${table} SET ${column}=? WHERE id=?`).run(identity, row.id);
          const itemId = reenrollId(db, binding, entity, row.id, identity);
          const other = db
            .prepare(
              "SELECT 1 FROM sync_membership WHERE entity=? AND local_id=? AND library_id<>?"
            )
            .get(entity, row.id, binding.library_id);
          if (other) throw new Error("row_belongs_to_another_library");
          addMembership(db, entity, row.id, itemId, binding.library_id);
          markDirty(db, entity, itemId, !!row.deleted_at);
          count++;
        }
      editions.capturePending(db);
      adapters.person.capturePending(db);
      adapters.voice_sample.capturePending(db);
      return { imported: count };
    });
  }
  function resume(spaceId) {
    let nextWriter;
    const result = withOrigin(db, "maintenance", () => {
      const binding = bound();
      if (binding?.state !== "suspended") throw new Error("suspended_binding_required");
      const space = db
        .prepare(
          "SELECT account_id FROM spaces WHERE id=? AND kind='private' AND deleted_at IS NULL"
        )
        .get(spaceId);
      if (!space) throw new Error("private_space_unavailable");
      db.prepare("UPDATE sync_binding SET state='active',reason=NULL,space_id=?,account_id=?").run(
        spaceId,
        space.account_id
      );
      for (const row of db
        .prepare(
          `SELECT e.entity,e.item_id FROM sync_evicted e JOIN sync_membership m
        USING(entity,item_id) WHERE e.action='detach' AND m.library_id=?`
        )
        .all(binding.library_id))
        detachLocal(db, row.entity, row.item_id);
      const op = frozen();
      const frozenDeletes = new Set(
        parse(op?.request_bytes, [])
          .filter((i) => i.op === "delete")
          .map((i) => i.id)
      );
      const imports = {};
      for (const entity of ["folder", "note"]) {
        const table = entity + "s";
        const members = db
          .prepare(
            `SELECT m.item_id,r.id AS editor_id,r.space_id,r.deleted_at,d.deleted AS dirty_delete,coalesce(d.deleted,c.item_id IS NOT NULL) AS intended_delete,s.deleted AS server_deleted FROM sync_membership m
          LEFT JOIN sync_dirty d USING(entity,item_id) LEFT JOIN sync_shadow s USING(entity,item_id)
          LEFT JOIN sync_cancelled_creates c USING(entity,item_id) LEFT JOIN ${table} r ON r.id=m.local_id AND r.client_${entity}_id=m.item_id
          WHERE m.library_id=? AND m.entity=? AND m.local_id>=0`
          )
          .all(binding.library_id, entity);
        for (const member of members) {
          const eligible = eligibleSpace(db, space, member.space_id);
          const pendingDelete = member.intended_delete || frozenDeletes.has(member.item_id);
          if ((member.editor_id == null || member.deleted_at) && pendingDelete) {
            // A mixed frozen batch may be abandoned below. Keep its tombstone
            // independently, without retaining access to a foreign editor row.
            if (!member.dirty_delete && frozenDeletes.has(member.item_id))
              markDirty(db, entity, member.item_id, true);
            if (member.editor_id != null && !eligible)
              db.prepare(
                "INSERT OR REPLACE INTO sync_evicted(entity,item_id,action) VALUES (?,?,'delete')"
              ).run(entity, member.item_id);
            continue;
          }
          if (member.editor_id == null && member.server_deleted) continue;
          if (member.space_id == null || !eligible || (member.deleted_at && !member.server_deleted))
            detachLocal(db, entity, member.item_id);
          else if (member.deleted_at || member.space_id !== spaceId)
            markDirty(db, entity, member.item_id, !!member.deleted_at);
        }
        imports[table] = db
          .prepare(
            `SELECT id FROM ${table} WHERE space_id=?
          AND deleted_at IS NULL`
          )
          .all(spaceId)
          .map((row) => row.id);
      }
      for (const [entity, spec] of Object.entries(account.entities)) {
        const members = db
          .prepare(
            `SELECT m.item_id,m.local_id,r.account_id,r.id FROM sync_membership m
          LEFT JOIN ${chat.entities[entity] ? `(${chat.chatRows(entity)})` : spec.table} r ON r.id=m.local_id WHERE m.entity=? AND m.library_id=?`
          )
          .all(entity, binding.library_id);
        for (const member of members)
          if (
            (member.local_id >= 0 && (!member.id || member.account_id !== space.account_id)) ||
            (member.local_id < 0 && binding.account_id !== space.account_id)
          )
            detachLocal(db, entity, member.item_id);
        imports[spec.plural] = account
          .importRows(db, entity, space.account_id)
          .map((row) => row.id);
      }
      // Retry the original receipt if every frozen item is still authorized.
      // A mixed batch cannot be edited or replayed safely. Rebuild retained
      // work under a fresh writer using the ordinary shadow-based merge.
      if (
        op &&
        parse(op.items).some(
          ({ entity, id }) =>
            !db
              .prepare("SELECT 1 FROM sync_membership WHERE entity=? AND item_id=?")
              .get(entity, id)
        )
      ) {
        db.prepare("UPDATE sync_ops SET state='done',outcome=? WHERE state<>'done'").run(
          JSON.stringify({ status: "account_change_rebased" })
        );
        nextWriter = uuid();
        db.prepare("UPDATE sync_binding SET writer_id=?,next_batch_no=1").run(nextWriter);
      }
      lastStatus = "idle";
      const imported = importLocal(imports);
      require("./localSchema").repairMemberAccounts(db);
      return imported;
    });
    if (nextWriter && writerIdStore)
      return Promise.resolve(writerIdStore.set(externalKey(), nextWriter)).then(() => result);
    return result;
  }
  return {
    pushOnce: () =>
      serialized(() => {
        releaseIncompleteUploads();
        return pushOnce();
      }),
    pullOnce: () => serialized(pullOnce),
    syncUntilQuiet: (options) => serialized(() => syncUntilQuiet(options)),
    setPolicy: (change) => serialized(() => setPolicy(change)),
    purgeHistory: (confirmation) => serialized(() => purgeHistory(confirmation)),
    reconcile: () =>
      serialized(async () => {
        const initialized = await ready();
        checkBinding();
        if (initialized.status !== "ok") return initialized;
        const handshake = await hello();
        checkBinding();
        if (handshake.status !== "ok") return handshake;
        if (handshake.reconciled) return handshake.reconciled;
        return reconcileRaw();
      }),
    status,
    resume,
    importLocal,
  };
}
module.exports = { createSyncEngine };

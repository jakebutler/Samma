const assert = require("node:assert/strict");
const { isDeepStrictEqual: equal } = require("node:util");
const { createHash } = require("node:crypto");
const { uuidv5 } = require("../../../src/helpers/sync/ids");

// Inputs come from the editor and the wire. No shadows, journal generations, or
// engine merge functions participate in deciding whether an edit survived.
class Reference {
  constructor() {
    this.intents = [];
    this.receipts = new Map();
    this.deliveries = [];
    this.copies = new Map();
    this.generatedBodies = new Map();
  }

  author(mac, id, op, before, after, cancelledFolderId) {
    this.intents.push({ mac, id, op, before, after, cancelledFolderId });
  }

  verifyPlacement(mac) {
    const binding = mac.engine.status().binding;
    assert.equal(binding.account_id, mac.activeAccount ?? null);
    for (const row of mac.db.prepare("SELECT * FROM sync_transcript_editions").all()) {
      const { blob, note_id } = JSON.parse(row.fields);
      const bytes = mac.db.prepare("SELECT data FROM sync_blobs WHERE hash=?").get(blob.$blob).data;
      assert.equal(bytes.length, blob.size);
      assert.equal(createHash("sha256").update(bytes).digest("hex"), blob.$blob);
      assert.equal(row.item_id, uuidv5(binding.library_id, note_id + ":" + blob.$blob));
      assert.doesNotMatch(bytes.toString(), /"suggestedProfileId":/);
    }
    for (const entity of ["note", "folder"]) {
      const invalid = mac.db
        .prepare(
          `SELECT m.item_id FROM sync_membership m
        JOIN ${entity}s r ON r.id=m.local_id LEFT JOIN spaces p ON p.id=r.space_id
        WHERE m.entity=? AND (p.kind IS NOT 'private' OR p.account_id IS NOT ? OR p.deleted_at IS NOT NULL)`
        )
        .all(entity, mac.activeAccount ?? null);
      assert.deepEqual(
        invalid,
        [],
        mac.name + " has a member outside its account's Private spaces"
      );
    }
    for (const [entity, table] of Object.entries({
      dictation: "transcriptions",
      dictionary_word: "custom_dictionary",
      snippet: "snippets",
      template: "actions",
      conversation: "agent_conversations",
    }))
      assert.deepEqual(
        mac.db
          .prepare(
            `SELECT m.item_id FROM sync_membership m JOIN ${table} r ON r.id=m.local_id WHERE m.entity=? AND r.account_id IS NOT ?`
          )
          .all(entity, binding.account_id),
        []
      );
    assert.deepEqual(
      mac.db
        .prepare(
          `SELECT m.item_id FROM sync_membership m
      JOIN agent_messages r ON r.id=m.local_id JOIN agent_conversations c ON c.id=r.conversation_id
      WHERE m.entity='message' AND (c.account_id IS NOT ? OR c.device_only OR c.space_id IS NOT NULL
        OR c.folder_id IS NOT NULL OR c.deleted_at IS NOT NULL OR NOT EXISTS (
          SELECT 1 FROM sync_membership p WHERE p.entity='conversation' AND p.local_id=c.id))`
        )
        .all(binding.account_id),
      []
    );
    for (const [id, expected] of mac.detached) {
      const row = mac.db
        .prepare("SELECT content,space_id FROM notes WHERE client_note_id=?")
        .get(id);
      if (expected.deletedByEditor)
        assert.ok(
          !row ||
            mac.db.prepare("SELECT deleted_at FROM notes WHERE client_note_id=?").get(id).deleted_at
        );
      else if (expected.returned) assert.equal(row, undefined);
      else assert.deepEqual(row, { content: expected.body, space_id: expected.space });
      assert.ok(
        !mac.db
          .prepare(
            "SELECT 1 FROM sync_membership m JOIN notes n ON n.id=m.local_id WHERE m.entity='note' AND n.client_note_id=?"
          )
          .get(id)
      );
      if (!expected.privateBody) continue;
      for (const { request } of this.receipts.values())
        assert.ok(
          !request.items.some((item) => item.id === id && item.set?.body === expected.privateBody),
          "destination content left its space"
        );
    }
  }

  committed(request, reply) {
    if (reply.status !== "ok") return;
    const key = `${request.writerId}:${request.batchNo}`;
    const prior = this.receipts.get(key);
    if (prior) {
      assert.deepEqual(request, prior.request, "a retry changed the frozen request");
      assert.deepEqual(reply, prior.reply, "a retry changed the receipt");
    } else {
      this.receipts.set(key, { request, reply, authored: this.intents.length });
    }
  }

  discarded(id, byId) {
    return (
      !byId.has(id) &&
      this.intents.some((i) => i.id === id && i.op === "delete") &&
      ![...this.receipts.values()].some(({ reply }) =>
        reply.results.some((r) => r.id === id && r.outcome === "applied")
      )
    );
  }

  verify(rows) {
    const byId = new Map(rows.map((row) => [row.id, row]));
    const commits = [...this.receipts.values()];
    const descendantIds = (id) => {
      const ids = new Set([id]);
      for (const parent of ids) for (const child of this.copies.get(parent) || []) ids.add(child);
      return ids;
    };
    const descendants = (id) => [...descendantIds(id)].map((i) => byId.get(i)).filter(Boolean);
    const created = this.intents.filter((i) => i.op === "create");
    const discarded = (id) => this.discarded(id, byId);
    for (const { id } of created)
      assert.ok(byId.has(id) || discarded(id), `authored item disappeared: ${id}`);
    for (const row of rows) {
      if (!row.deleted && row.entity === "transcript_edition") {
        const note = byId.get(row.fields.note_id);
        assert.ok(note?.entity === "note" && !note.deleted);
        if (row.fields.parent_edition)
          assert.equal(byId.get(row.fields.parent_edition)?.fields.note_id, note.id);
      }
      if (row.entity === "note" && row.fields.transcript_edition)
        assert.equal(byId.get(row.fields.transcript_edition)?.fields.note_id, row.id);
      if (row.deleted)
        assert.ok(
          this.intents.some((i) => i.id === row.id && i.op === "delete"),
          `unintended deletion: ${row.id}`
        );
    }
    for (const i of this.intents.filter((i) => i.op === "delete")) {
      if (!byId.get(i.id)?.deleted && !discarded(i.id)) {
        assert.fail(
          `lost delete: ${JSON.stringify(i)}, ` +
            JSON.stringify(
              commits
                .flatMap(({ request, reply }) =>
                  request.items.map((op, n) => ({ op, result: reply.results[n] }))
                )
                .filter(({ op }) => op.id === i.id)
            )
        );
      }
    }
    function contains(row, field, value, original) {
      if (row.deleted) return false;
      const actual = row.fields[field];
      if (equal(actual, value)) return true;
      return (
        row.id !== original &&
        field === "title" &&
        ["Variant: ", "Recovered: "].some((prefix) => actual === prefix + value)
      );
    }
    const retained = (id, field, value, start) => {
      // An explicitly deleted row satisfies a concurrent field clear even
      // when the two Macs issued the same clear on either side of the delete.
      if (
        value === undefined &&
        byId.get(id)?.deleted &&
        this.intents.some((intent) => intent.id === id && intent.op === "delete")
      )
        return true;
      if (descendants(id).some((row) => contains(row, field, value, id))) return true;
      // For equal-length paragraph replacements the edited blocks can survive
      // verbatim in a combined document. Treat insertions, removals and full
      // rewrites conservatively. This oracle does not call the Markdown merger.
      const author = this.intents[start - 1];
      if (
        field === "body" &&
        author?.id === id &&
        author.op === "edit" &&
        author.after.body === value &&
        typeof author.before.body === "string"
      ) {
        const before = author.before.body.split("\n\n");
        const after = value.split("\n\n");
        const edited = after
          .map((block, i) => (block === before[i] ? -1 : i))
          .filter((i) => i >= 0);
        if (
          before.length === after.length &&
          edited.length > 0 &&
          edited.length < after.length &&
          descendants(id).some((row) => {
            const blocks = row.fields.body?.split("\n\n");
            return (
              !row.deleted &&
              blocks?.length === after.length &&
              edited.every((i) => blocks[i] === after[i])
            );
          })
        )
          return true;
      }
      // A Mac may have selected a folder offline after another Mac deleted it.
      // Applying that intentional tombstone releases even these later links.
      if (
        field === "folder_id" &&
        byId.get(value)?.deleted &&
        this.intents.some((i) => i.id === value && i.op === "delete")
      )
        return true;
      // A folder move also explicitly cancels a deferred placement, even when
      // the editor shows root while waiting for that folder to arrive.
      if (
        field === "folder_id" &&
        value != null &&
        this.intents
          .slice(start)
          .some(
            (i) =>
              descendantIds(id).has(i.id) &&
              i.cancelledFolderId === value &&
              Object.hasOwn(i.after, field) &&
              !equal(value, i.after[field])
          )
      )
        return true;
      // Otherwise a later edit must have seen these exact bytes to replace them.
      return this.intents
        .slice(start)
        .some(
          (i) =>
            descendantIds(id).has(i.id) &&
            i.op !== "create" &&
            contains({ id: i.id, fields: i.before }, field, value, id) &&
            (["delete", "detach"].includes(i.op) ||
              (Object.hasOwn(i.after, field) && !equal(value, i.after[field])))
        );
    };
    for (const { request, reply, authored } of commits) {
      for (const [index, item] of request.items.entries()) {
        const result = reply.results[index];
        assert.equal(result.id, item.id);
        if (!["applied", "equivalent"].includes(result.outcome)) continue;
        assert.ok(byId.has(item.id), `acknowledged item disappeared: ${item.id}`);
        // Restoring a known tombstone into an empty library needs a create
        // before the delete. Its placeholder fields were never authored.
        if (
          item.op === "create" &&
          byId.get(item.id).deleted &&
          this.intents.slice(0, authored).some((i) => i.id === item.id && i.op === "delete") &&
          (item.set.title === "Deleted note" || item.set.name === "Deleted folder " + item.id)
        )
          continue;
        const fields = { ...item.set, ...result.fields };
        for (const key of item.clear) fields[key] = undefined;
        for (const [field, value] of Object.entries(fields)) {
          // Typing can supersede an edit while the request is in flight. Find
          // the last authorship of this value before the server accepted it.
          const at = this.intents
            .slice(0, authored)
            .findLastIndex(
              (i) =>
                i.id === item.id &&
                i.op !== "delete" &&
                i.op !== "undo_to_base" &&
                Object.hasOwn(i.after, field) &&
                equal(i.after[field], value)
            );
          if (!retained(item.id, field, value, at + 1)) {
            assert.fail(
              `lost acknowledged ${field} on ${item.id}: ${JSON.stringify(value)}; ` +
                JSON.stringify({
                  rows: descendants(item.id),
                  intents: this.intents.filter((i) => i.id === item.id),
                })
            );
          }
        }
      }
    }
    // A generation lost before it ever made a request has no receipt to check.
    for (const [index, i] of this.intents.entries()) {
      if (i.op !== "undo_to_base" && Object.hasOwn(i.after, "body"))
        assert.ok(
          retained(i.id, "body", i.after.body, index + 1),
          `lost authored body: ${JSON.stringify(i)}; ` +
            JSON.stringify({
              rows: descendants(i.id),
              intents: this.intents.filter((entry) => descendantIds(i.id).has(entry.id)),
            })
        );
    }
  }
}
module.exports = { Reference };

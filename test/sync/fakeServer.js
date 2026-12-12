const {
  canonicalJson,
  sha256,
  postgresJsonText: pgJson,
} = require("../../src/helpers/sync/canonicalJson");
const { isUuid } = require("../../src/helpers/sync/ids");
const { CHUNK_SIZE, MAX_BLOB_SIZE, isBlob } = require("../../src/helpers/sync/blobs");
const { validHash, validEntry } = require("../../src/helpers/sync/adapters/attachment");
const { ATTACHMENTS_SCHEMA_VERSION } = require("../../src/helpers/sync/attachments");
const GRACE = 7 * 86400;
const copy = (value) => JSON.parse(JSON.stringify(value));
function contentHash(item) {
  return sha256(
    pgJson({
      entity: item.entity,
      deleted: item.deleted,
      fields: item.fields,
    })
  );
}
// Size of an uncompressed JSONB datum (including the varlena header). The
// push limit measures this representation. Stored pull fields may be compressed
// by PostgreSQL; the fake uses a conservative uncompressed byte budget there.
function jsonbSize(value) {
  const align = (n) => (n + 3) & ~3;
  function numericSize(number) {
    const decimal = pgJson(number).replace(/^-/, "");
    const [integer, fraction = ""] = decimal.split(".");
    const left = integer.padStart(Math.ceil(integer.length / 4) * 4, "0");
    const right = fraction.padEnd(Math.ceil(fraction.length / 4) * 4, "0");
    const groups = (left + right).match(/.{4}/g) || [];
    let weight = left.length / 4 - 1;
    while (groups.length && Number(groups[0]) === 0) {
      groups.shift();
      weight--;
    }
    while (groups.length && Number(groups.at(-1)) === 0) groups.pop();
    if (!groups.length) weight = 0;
    return 4 + (fraction.length <= 63 && weight >= -64 && weight <= 63 ? 2 : 4) + groups.length * 2;
  }
  function add(size, input) {
    if (input === null || typeof input === "boolean") return size;
    if (typeof input === "string") return size + Buffer.byteLength(input);
    if (typeof input === "number") return align(size) + numericSize(input);
    return align(size) + container(input);
  }
  function container(input) {
    if (Array.isArray(input)) return input.reduce(add, 4 + 4 * input.length);
    const keys = Object.keys(input).sort(
      (a, b) =>
        Buffer.byteLength(a) - Buffer.byteLength(b) ||
        Buffer.compare(Buffer.from(a), Buffer.from(b))
    );
    let size = 4 + 8 * keys.length + keys.reduce((n, key) => n + Buffer.byteLength(key), 0);
    for (const key of keys) size = add(size, input[key]);
    return size;
  }
  return value && typeof value === "object" ? 4 + container(value) : 4 + add(8, value);
}
class FakeServer {
  constructor({
    libraryId = "10000000-0000-4000-8000-000000000001",
    instanceId = "20000000-0000-4000-8000-000000000001",
    epoch = 1,
    schemaVersion = ATTACHMENTS_SCHEMA_VERSION,
    attachmentByteLimit = Infinity,
    moveTargetImporting = false,
    now = () => "2026-12-10T00:00:00.000Z",
  } = {}) {
    this.libraryId = libraryId;
    this.instanceId = instanceId;
    this.epoch = epoch;
    this.schemaVersion = schemaVersion;
    this.parents = new Map();
    this.state = "active";
    this.minWriterVersion = 1;
    this.now = now;
    this.items = new Map();
    this.receipts = new Map();
    this.changes = new Map();
    this.blobs = new Map();
    this.attachments = new Map();
    this.objects = new Map();
    this.uploads = new Map();
    this.removedDevices = new Set();
    this.revokedSessions = new Set();
    this.sessions = new Map();
    this.moveTargetImporting = moveTargetImporting;
    this.attachmentByteLimit = attachmentByteLimit;
    this.lastSeq = 0;
    this.policy = {};
    this.policyRev = 0;
    this.broadcasts = [];
    this.chainHead = "";
    this.faults = [];
    this.calls = [];
  }
  injectFault(kind, method = "push", gate) {
    this.faults.push({ kind, method, gate });
  }
  transport({
    deviceId = "30000000-0000-4000-8000-000000000001",
    libraryId = this.libraryId,
    sessionId = deviceId,
  } = {}) {
    if (libraryId === this.libraryId && sessionId && !this.sessions.has(deviceId))
      this.sessions.set(deviceId, sessionId);
    return Object.fromEntries(
      [
        "hello",
        "setPolicy",
        "push",
        "pull",
        "putBlobChunks",
        "getBlob",
        "inventory",
        "attachmentReserve",
        "attachmentStored",
        "attachmentInventory",
        "attachmentGc",
        "attachmentForget",
        "attachmentPurgeMoved",
        "createAttachmentUpload",
        "headAttachmentUpload",
        "patchAttachmentUpload",
        "getAttachment",
        "deleteAttachment",
      ].map((method) => [
        method,
        async (...args) => {
          const at = this.faults.findIndex((fault) => fault.method === method);
          const fault = at < 0 ? null : this.faults.splice(at, 1)[0];
          this.calls.push({
            method,
            args: args[0]?.bytes ? [{ ...args[0], bytes: args[0].bytes.length }] : copy(args),
          });
          const network = () =>
            Object.assign(new Error("Injected network failure"), { code: "network" });
          if (fault?.kind === "drop_request") throw network();
          if (fault?.kind === "delay") await fault.gate;
          if (
            libraryId !== this.libraryId ||
            !deviceId ||
            !sessionId ||
            this.sessions.get(deviceId) !== sessionId ||
            this.removedDevices.has(deviceId) ||
            this.revokedSessions.has(sessionId) ||
            this.state === "erased"
          )
            throw Object.assign(new Error("samma:not_a_device"), { code: "42501" });
          const result =
            method === "hello"
              ? this.hello(args[0], args[1], args[2], args[3], deviceId)
              : this[method](...args, deviceId);
          if (fault?.kind === "lose_reply") throw network();
          return result.bytes ? { ...result, bytes: Buffer.from(result.bytes) } : copy(result);
        },
      ])
    );
  }
  guard(epoch, write = false) {
    if (this.state === "erased")
      throw Object.assign(new Error("samma:not_a_device"), { code: "42501" });
    if (epoch !== this.epoch) return { status: "stale_epoch", epoch: this.epoch };
    if (write && this.state !== "active")
      return { status: "moved_or_frozen", state: this.state, moved_to: this.movedTo ?? null };
    return null;
  }
  hello(epoch, device, cursor = null, chain = null, deviceId) {
    this.guard(this.epoch); // hello skips epoch checks, but still authenticates the library.
    if (!device || typeof device !== "object" || Array.isArray(device))
      return { status: "invalid_request" };
    return {
      status: "ok",
      library_id: this.libraryId,
      instance_id: this.instanceId,
      epoch: this.epoch,
      state: this.state,
      moved_to: this.movedTo ?? null,
      schema_version: this.schemaVersion,
      policy: copy(this.policy),
      policy_rev: this.policyRev,
      min_writer_version: this.minWriterVersion,
      last_seq: this.lastSeq,
      chain_head: this.chainHead,
      device_id: deviceId,
      storage_bytes:
        [...this.blobs.values()].reduce(
          (n, b) => n + [...b.chunks.values()].reduce((total, bytes) => total + bytes.length, 0),
          0
        ) + [...this.items.values()].reduce((n, item) => n + jsonbSize(item.fields), 0),
      cursor_ok:
        cursor == null
          ? null
          : (cursor === 0 && chain === "") ||
            (this.changes.has(cursor) && this.changes.get(cursor).chain === chain),
    };
  }
  broadcast(payload) {
    this.broadcasts.push({
      topic: "samma:lib:" + this.libraryId,
      event: "changed",
      private: true,
      payload,
    });
  }
  setPolicy({ epoch, expectedRev, policy }, deviceId) {
    const guarded = this.guard(epoch, true);
    if (guarded) return guarded;
    if (
      !policy ||
      typeof policy !== "object" ||
      Array.isArray(policy) ||
      Object.values(policy).some((value) => typeof value !== "boolean") ||
      Buffer.byteLength(pgJson(policy)) > 4096
    )
      return { status: "invalid_request", code: "invalid_policy" };
    if (this.policyRev !== expectedRev)
      return { status: "conflict", policy: copy(this.policy), policy_rev: this.policyRev };
    this.policy = copy(policy);
    this.policyRev++;
    this.broadcast({ policy_rev: this.policyRev, device_id: deviceId });
    return { status: "ok", policy: copy(this.policy), policy_rev: this.policyRev };
  }
  commit(item) {
    const prior = this.items.get(item.id)?.seq || 0;
    item.seq = ++this.lastSeq;
    this.items.set(item.id, item);
    if (!item.deleted && ["conversation", "message"].includes(item.entity)) {
      const parent =
        item.entity === "message" ? item.fields.conversation_id : item.fields.fork_parent_id;
      if (parent) this.parents.set(item.id, parent);
    }
    this.chainHead = sha256(`${this.chainHead}:${item.seq}:${item.id}:${contentHash(item)}`);
    this.changes.set(item.seq, { id: item.id, chain: this.chainHead });
    return prior;
  }
  folderFields(id, fields) {
    if (
      typeof fields.name !== "string" ||
      !fields.name ||
      (fields.parent_id != null && !isUuid(fields.parent_id)) ||
      (fields.sort_order != null && typeof fields.sort_order !== "number") ||
      (Object.hasOwn(fields, "default_key") && typeof fields.default_key !== "string")
    )
      throw new Error("folder_graph");
    if (fields.parent_id) {
      const parent = this.items.get(fields.parent_id);
      if (
        parent?.entity !== "folder" ||
        parent.deleted ||
        parent.fields.parent_id ||
        fields.parent_id === id ||
        [...this.items.values()].some(
          (x) => !x.deleted && x.entity === "folder" && x.fields.parent_id === id
        )
      )
        throw new Error("folder_graph");
    }
    if (
      Object.hasOwn(fields, "default_key") &&
      [...this.items.values()].some(
        (item) =>
          item.entity === "folder" &&
          !item.deleted &&
          item.id !== id &&
          item.fields.default_key === fields.default_key
      )
    )
      throw new Error("default_key_mismatch");
    const names = new Set(
      [...this.items.values()]
        .filter((x) => x.id !== id && x.entity === "folder" && !x.deleted)
        .map((x) => x.fields.name.toLowerCase())
    );
    const original = fields.name;
    let n = 2;
    while (names.has(fields.name.toLowerCase())) fields.name = `${original} (${n++})`;
  }
  push({ epoch, writerId, writerVersion = 1, batchNo, requestHash, items }, deviceId) {
    const guarded = this.guard(epoch, true);
    if (guarded) return guarded;
    if (writerVersion < this.minWriterVersion) return { status: "writer_too_old" };
    if (
      !Array.isArray(items) ||
      !isUuid(writerId) ||
      !Number.isSafeInteger(batchNo) ||
      batchNo < 1 ||
      typeof requestHash !== "string"
    )
      return { status: "invalid_request" };
    if (
      items.length > 200 ||
      jsonbSize(items) > 2 * 1048576 ||
      items.some((x) =>
        Object.values(x.set || {}).some((v) => Buffer.byteLength(pgJson(v)) > 65536)
      )
    )
      return { status: "too_large" };
    const receipt = this.receipts.get(writerId);
    if (receipt && batchNo === receipt.batchNo)
      return requestHash === receipt.requestHash
        ? copy(receipt.outcome)
        : { status: "batch_hash_mismatch" };
    if (receipt && batchNo < receipt.batchNo)
      return { status: "batch_too_old", last_batch_no: receipt.batchNo };
    if (batchNo !== (receipt?.batchNo || 0) + 1)
      return { status: "batch_out_of_order", expected_batch_no: (receipt?.batchNo || 0) + 1 };
    const results = items.map((op) => this.apply(op));
    const outcome = { status: "ok", batch_no: batchNo, results, last_seq: this.lastSeq };
    this.receipts.set(writerId, { batchNo, requestHash, outcome: copy(outcome) });
    if (results.some((result) => result.outcome === "applied"))
      this.broadcast({ seq: this.lastSeq, device_id: deviceId });
    return outcome;
  }
  withdraw(op) {
    const current = this.items.get(op.id);
    const ids = new Set([op.id]);
    for (const id of ids) {
      if (this.items.get(id)?.entity === "message") continue;
      for (const [child, parent] of this.parents) if (parent === id) ids.add(child);
    }
    let changed = false;
    for (const id of ids) {
      const item = this.items.get(id);
      if (item?.withdrawn) continue;
      changed = true;
      this.commit({
        id,
        entity: item?.entity ?? "conversation",
        deleted: true,
        withdrawn: true,
        fields: {},
        field_revs: {},
        lifecycle_rev: this.lastSeq + 1,
        origin: op.origin ?? null,
      });
    }
    const root = this.items.get(op.id);
    return {
      id: op.id,
      outcome: changed ? "applied" : "equivalent",
      seq: root.seq,
      lifecycle_rev: root.lifecycle_rev,
      field_revs: {},
      ...(changed && { prior_seq: current?.seq ?? 0 }),
      withdrawn_ids: [...ids],
    };
  }
  apply(op) {
    const rejected = (code) => ({ id: op?.id, outcome: "rejected", code });
    if (op?.op === "withdraw") {
      if (op.entity !== "conversation") return rejected("invalid_op");
      if (!isUuid(op.id)) return rejected("invalid_request");
      const prior = this.items.get(op.id);
      if (prior && prior.entity !== op.entity) return rejected("entity_mismatch");
      return this.withdraw(op);
    }
    if (
      !op ||
      !isUuid(op.id) ||
      typeof op.entity !== "string" ||
      !["create", "patch", "delete"].includes(op.op) ||
      !op.expected ||
      (op.set != null && (typeof op.set !== "object" || Array.isArray(op.set))) ||
      (op.clear != null && !Array.isArray(op.clear))
    )
      return rejected("invalid_request");
    const current = this.items.get(op.id);
    if (current?.withdrawn) return rejected("conversation_withdrawn");
    const set = op.set || {};
    const clear = op.clear || [];
    const keys =
      op.op === "delete"
        ? []
        : op.op === "create"
          ? Object.keys(set)
          : [...new Set([...Object.keys(set), ...clear])];
    if (clear.some((key) => Object.hasOwn(set, key))) return rejected("invalid_request");
    for (const ref of Object.values(set))
      if (
        ref &&
        typeof ref === "object" &&
        Object.hasOwn(ref, "$blob") &&
        (!isBlob(ref) ||
          !this.blobs.get(ref.$blob)?.complete ||
          this.blobs.get(ref.$blob).size !== ref.size)
      )
        return rejected("blob_missing");
    if (current && current.entity !== op.entity) return rejected("entity_mismatch");
    if (["message", "conversation"].includes(op.entity) && op.op !== "delete") {
      const message = op.entity === "message";
      const key = message ? "conversation_id" : "fork_parent_id";
      const parentId = clear.includes(key)
        ? undefined
        : Object.hasOwn(set, key)
          ? set[key]
          : current?.fields[key];
      const parent = this.items.get(parentId);
      if (parent?.withdrawn) return rejected("conversation_withdrawn");
      if (op.op === "patch" && current && !current.deleted && parentId !== current.fields[key])
        return rejected("conversation_immutable");
      if (
        (message || (op.op === "create" && parentId != null)) &&
        (!parent || parent.entity !== "conversation" || parent.deleted)
      )
        return rejected("conversation_missing");
    }
    const conflict = () => {
      const snapshot = copy(current);
      delete snapshot.id;
      return { id: op.id, outcome: "conflict", server: snapshot };
    };
    const equivalent = () => ({
      id: op.id,
      outcome: "equivalent",
      seq: current.seq,
      lifecycle_rev: current.lifecycle_rev,
      field_revs: Object.fromEntries(keys.map((k) => [k, current.field_revs[k] || 0])),
    });
    let fields;
    if (op.op === "create") {
      if (op.expected.lifecycle_rev !== 0) return rejected("invalid_request");
      if (current)
        return !current.deleted && canonicalJson(current.fields) === canonicalJson(set)
          ? equivalent()
          : conflict();
      fields = copy(set);
    } else {
      if (!current) return rejected("not_found");
      if (op.op === "delete") {
        if (current.deleted) return equivalent();
        if (current.seq !== op.expected.seq) return conflict();
        if (
          op.entity === "folder" &&
          [...this.items.values()].some(
            (x) => x.entity === "folder" && !x.deleted && x.fields.parent_id === op.id
          )
        )
          return rejected("folder_graph");
        const next = {
          ...copy(current),
          fields: {},
          field_revs: {},
          deleted: true,
          lifecycle_rev: this.lastSeq + 1,
          origin: op.origin ?? null,
        };
        const prior_seq = this.commit(next);
        return {
          id: op.id,
          outcome: "applied",
          seq: next.seq,
          prior_seq,
          lifecycle_rev: next.lifecycle_rev,
          field_revs: {},
        };
      }
      if (
        current.deleted ||
        current.lifecycle_rev !== op.expected.lifecycle_rev ||
        keys.some((k) => (current.field_revs[k] || 0) !== (op.expected.fields?.[k] || 0))
      )
        return conflict();
      fields = { ...copy(current.fields), ...copy(set) };
      for (const key of clear) delete fields[key];
    }
    if (op.entity === "attachment") {
      const row = this.attachments.get(fields.hash);
      if (row?.state !== "stored" || this.objects.get(fields.hash)?.length !== row.size)
        return rejected("attachment_missing");
      row.unreferencedSince = null;
    }
    const proposedName = fields.name;
    try {
      if (
        op.entity === "folder" &&
        (!current || canonicalJson(fields) !== canonicalJson(current.fields))
      )
        this.folderFields(op.id, fields);
    } catch (error) {
      return rejected(error.message);
    }
    const renamed = op.entity === "folder" && fields.name !== proposedName;
    const adjustment = renamed ? { fields: { name: fields.name } } : {};
    if (renamed && !keys.includes("name")) keys.push("name");
    if (current && canonicalJson(fields) === canonicalJson(current.fields))
      return { ...equivalent(), ...adjustment };
    const changed = keys;
    const next = {
      id: op.id,
      entity: op.entity,
      seq: 0,
      lifecycle_rev: current?.lifecycle_rev || this.lastSeq + 1,
      deleted: false,
      fields,
      field_revs: { ...(current?.field_revs || {}) },
      origin: op.origin ?? null,
    };
    for (const key of changed) next.field_revs[key] = this.lastSeq + 1;
    const prior_seq = this.commit(next);
    return {
      id: op.id,
      outcome: "applied",
      seq: next.seq,
      prior_seq,
      lifecycle_rev: next.lifecycle_rev,
      field_revs: Object.fromEntries(changed.map((k) => [k, next.field_revs[k]])),
      ...adjustment,
    };
  }
  pull({ epoch, cursor, maxItems = 500, maxBytes = 4000000 }) {
    const guarded = this.guard(epoch);
    if (guarded) return guarded;
    if (!Number.isSafeInteger(cursor) || cursor < 0 || maxItems < 1 || maxBytes < 1)
      return { status: "invalid_request" };
    const all = [...this.items.values()]
      .filter((x) => x.seq > cursor)
      .sort((a, b) => a.seq - b.seq);
    const items = [];
    let bytes = 0;
    for (const item of all) {
      const size = jsonbSize(item.fields);
      if (items.length && (items.length >= maxItems || bytes + size > maxBytes)) break;
      items.push(copy(item));
      bytes += size;
    }
    const nextCursor = items.at(-1)?.seq ?? cursor;
    return {
      status: "ok",
      epoch: this.epoch,
      last_seq: this.lastSeq,
      items,
      next_cursor: nextCursor,
      next_chain: nextCursor === 0 ? "" : this.changes.get(nextCursor)?.chain,
      more: all.some((x) => x.seq > nextCursor),
    };
  }
  putBlobChunks({ epoch, hash, size, chunkCount, chunks }) {
    const guarded = this.guard(epoch, true);
    if (guarded) return guarded;
    if (size > MAX_BLOB_SIZE) return { status: "too_large" };
    if (
      !/^[0-9a-f]{64}$/.test(hash) ||
      size < 0 ||
      (chunkCount !== Math.ceil(size / CHUNK_SIZE) && !(size === 0 && chunkCount === 1)) ||
      !Array.isArray(chunks) ||
      chunks.some(
        (c) =>
          !Number.isInteger(c.n) ||
          c.n < 0 ||
          c.n >= chunkCount ||
          Buffer.from(c.data, "base64").length !== Math.min(CHUNK_SIZE, size - c.n * CHUNK_SIZE)
      )
    )
      return { status: "invalid_request" };
    let blob = this.blobs.get(hash);
    if (blob && (blob.size !== size || blob.chunkCount !== chunkCount))
      return { status: "invalid_request" };
    if (!blob) {
      blob = { size, chunkCount, chunks: new Map(), complete: false };
      this.blobs.set(hash, blob);
    }
    for (const chunk of chunks)
      if (!blob.chunks.has(chunk.n)) blob.chunks.set(chunk.n, Buffer.from(chunk.data, "base64"));
    if (blob.chunks.size === chunkCount) {
      if (
        sha256(
          Buffer.concat([...blob.chunks].sort(([a], [b]) => a - b).map(([, data]) => data))
        ) !== hash
      ) {
        this.blobs.delete(hash);
        return { status: "invalid_request", code: "hash_mismatch" };
      }
      blob.complete = true;
    }
    return {
      status: "ok",
      complete: blob.complete,
      missing: Array.from({ length: chunkCount }, (_, n) => n).filter((n) => !blob.chunks.has(n)),
    };
  }
  getBlob({ epoch, hash, fromChunk = 0, maxChunks = 4 }) {
    const guarded = this.guard(epoch);
    if (guarded) return guarded;
    if (
      !Number.isInteger(fromChunk) ||
      fromChunk < 0 ||
      !Number.isInteger(maxChunks) ||
      maxChunks < 0
    )
      return { status: "invalid_request" };
    const blob = this.blobs.get(hash);
    if (!blob?.complete) return { status: "not_found" };
    return {
      status: "ok",
      size: blob.size,
      chunk_count: blob.chunkCount,
      chunks: [...blob.chunks]
        .sort(([a], [b]) => a - b)
        .filter(([n]) => n >= fromChunk)
        .slice(0, maxChunks)
        .map(([n, bytes]) => ({ n, data: bytes.toString("base64") })),
    };
  }
  inventory({ epoch, afterId = null, limit = 1000 }) {
    const guarded = this.guard(epoch);
    if (guarded) return guarded;
    if (!Number.isInteger(limit) || limit < 1) return { status: "invalid_request" };
    const all = [...this.items.values()]
      .sort((a, b) => a.id.localeCompare(b.id))
      .filter((x) => !afterId || x.id > afterId);
    const items = all.slice(0, limit).map((x) => ({
      id: x.id,
      entity: x.entity,
      seq: x.seq,
      lifecycle_rev: x.lifecycle_rev,
      deleted: x.deleted,
      ...(x.withdrawn && { withdrawn: true }),
      content_hash: contentHash(x),
    }));
    return {
      status: "ok",
      last_seq: this.lastSeq,
      items,
      next_after_id: all.length > limit ? items.at(-1).id : null,
    };
  }
  writableAttachment() {
    return this.state === "active" || (this.state === "frozen" && this.moveTargetImporting);
  }
  attachmentReserve({ epoch, hash, size, mime }, deviceId) {
    const denied = this.guard(epoch, !this.writableAttachment());
    if (denied) return denied;
    if (!validEntry({ hash, size, mime })) return { status: "invalid_request" };
    const prior = this.attachments.get(hash);
    if (
      prior?.state === "stored" &&
      !this.objects.has(hash) &&
      prior.size === size &&
      prior.mime === mime
    ) {
      Object.assign(prior, {
        state: "reserved",
        reservedAt: Date.parse(this.now()),
        reservedBy: deviceId,
        unreferencedSince: null,
      });
    }
    if (prior)
      return prior.size === size && prior.mime === mime
        ? { status: "ok", state: prior.state }
        : { status: "invalid_request" };
    if (
      [...this.attachments.values()].reduce((total, row) => total + row.size, size) >
      this.attachmentByteLimit
    )
      return { status: "library_full" };
    this.attachments.set(hash, {
      hash,
      size,
      mime,
      state: "reserved",
      reservedBy: deviceId,
      reservedAt: Date.parse(this.now()),
    });
    return { status: "ok", state: "reserved" };
  }
  attachmentStored({ epoch, hash }) {
    const denied = this.guard(epoch, !this.writableAttachment());
    if (denied) return denied;
    const row = this.attachments.get(hash);
    if (!row || this.objects.get(hash)?.length !== row.size) return { status: "not_found" };
    if (row.state === "reserved") row.unreferencedSince = null;
    row.state = "stored";
    return { status: "ok", state: "stored" };
  }
  attachmentInventory({ epoch, afterHash = null, limit = 1000 }) {
    const denied = this.guard(epoch);
    if (denied) return denied;
    if (!Number.isInteger(limit) || limit < 1 || (afterHash != null && !validHash(afterHash)))
      return { status: "invalid_request" };
    const hashes = [...this.attachments.keys()]
      .filter((hash) => !afterHash || hash > afterHash)
      .sort();
    const items = hashes.slice(0, limit).map((hash) => {
      const { size, mime, state } = this.attachments.get(hash);
      return { hash, size, mime, state };
    });
    return {
      status: "ok",
      items,
      next_after_hash: hashes.length > limit ? items.at(-1).hash : null,
    };
  }
  referenced(hash) {
    return [...this.items.values()].some(
      (item) => item.entity === "attachment" && !item.deleted && item.fields.hash === hash
    );
  }
  eligible(hash, graceSeconds = GRACE) {
    const row = this.attachments.get(hash);
    if (!row) return false;
    if (this.state === "moved" && row.purging) return true;
    if (this.state !== "active" || this.moveTargetImporting || this.referenced(hash)) return false;
    const now = Date.parse(this.now());
    return (
      (row.unreferencedSince != null &&
        now - row.unreferencedSince > Math.max(GRACE, graceSeconds) * 1000) ||
      (row.state === "reserved" && now - row.reservedAt > GRACE * 1000)
    );
  }
  attachmentGc({ epoch, graceSeconds = GRACE }) {
    const denied = this.guard(epoch);
    if (denied) return denied;
    if (this.state !== "active" || this.moveTargetImporting) return { status: "ok", deletable: [] };
    const deletable = [];
    for (const [hash, row] of this.attachments) {
      if (this.referenced(hash)) row.unreferencedSince = null;
      else row.unreferencedSince ??= Date.parse(this.now());
      if (this.eligible(hash, graceSeconds)) deletable.push(hash);
    }
    return { status: "ok", deletable: deletable.sort() };
  }
  attachmentPurgeMoved({ epoch }) {
    const denied = this.guard(epoch);
    if (denied) return denied;
    if (this.state !== "moved") return { status: "not_moved" };
    for (const row of this.attachments.values()) row.purging = true;
    return { status: "ok", deletable: [...this.attachments.keys()].sort() };
  }
  attachmentForget({ epoch, hash }) {
    const denied = this.guard(epoch);
    if (denied) return denied;
    if (this.state === "frozen" || this.moveTargetImporting)
      return { status: "moved_or_frozen", state: this.state, moved_to: this.movedTo ?? null };
    if (
      !validHash(hash) ||
      this.objects.has(hash) ||
      (this.attachments.has(hash) && !this.eligible(hash))
    )
      return { status: "invalid_request" };
    this.attachments.delete(hash);
    return { status: "ok" };
  }
  attachmentAccess({ libraryId, hash, bucket = "samma-attachments" }, op) {
    if (
      libraryId !== this.libraryId ||
      bucket !== "samma-attachments" ||
      !validHash(hash) ||
      this.state === "erased"
    )
      return false;
    if (op === "select") return true;
    if (op === "insert")
      return this.writableAttachment() && this.attachments.get(hash)?.state === "reserved";
    return op === "delete" && this.eligible(hash);
  }
  createAttachmentUpload(args, deviceId) {
    if (
      !this.attachmentAccess(args, "insert") ||
      !validEntry(args) ||
      args.size !== this.attachments.get(args.hash)?.size ||
      args.upsert
    )
      return { status: "storage_refused" };
    if (this.objects.has(args.hash)) return { status: "already_exists" };
    const url = "/storage/v1/upload/resumable/" + (this.uploads.size + 1);
    this.uploads.set(url, { ...args, deviceId, bytes: Buffer.alloc(0) });
    return { status: "ok", url };
  }
  headAttachmentUpload({ url }, deviceId) {
    const upload = this.uploads.get(url);
    if (!upload) return { status: "not_found" };
    if (upload.deviceId !== deviceId || !this.attachmentAccess(upload, "insert"))
      return { status: "storage_refused" };
    return { status: "ok", offset: upload.bytes.length };
  }
  patchAttachmentUpload({ url, offset, bytes }, deviceId) {
    const head = this.headAttachmentUpload({ url }, deviceId);
    if (head.status !== "ok") return head;
    const upload = this.uploads.get(url);
    if (this.objects.has(upload.hash) || offset !== head.offset)
      return { status: "already_exists" };
    if (!bytes.length || bytes.length > 6 * 1048576 || offset + bytes.length > upload.size)
      return { status: "413" };
    upload.bytes = Buffer.concat([upload.bytes, bytes]);
    if (upload.bytes.length === upload.size) this.objects.set(upload.hash, upload.bytes);
    return { status: "ok", offset: upload.bytes.length };
  }
  getAttachment(args) {
    if (!this.attachmentAccess(args, "select")) return { status: "storage_refused" };
    const bytes = this.objects.get(args.hash);
    return bytes ? { status: "ok", bytes } : { status: "not_found" };
  }
  deleteAttachment(args) {
    if (!this.attachmentAccess(args, "delete")) return { status: "storage_refused" };
    return { status: this.objects.delete(args.hash) ? "ok" : "not_found" };
  }
  snapshot() {
    return {
      attachments: copy([...this.attachments]),
      objects: [...this.objects].map(([key, bytes]) => [key, bytes.toString("base64")]),
      items: copy([...this.items]),
      parents: [...this.parents],
      receipts: copy([...this.receipts]),
      changes: copy([...this.changes]),
      lastSeq: this.lastSeq,
      policy: copy(this.policy),
      policyRev: this.policyRev,
      chainHead: this.chainHead,
      blobs: [...this.blobs].map(([hash, blob]) => [
        hash,
        { ...blob, chunks: [...blob.chunks].map(([n, data]) => [n, data.toString("base64")]) },
      ]),
    };
  }
  restore(snapshot) {
    this.attachments = new Map(copy(snapshot.attachments || []));
    this.objects = new Map(
      (snapshot.objects || []).map(([key, data]) => [key, Buffer.from(data, "base64")])
    );
    this.uploads.clear();
    this.items = new Map(copy(snapshot.items));
    this.parents = new Map(snapshot.parents);
    this.receipts = new Map(copy(snapshot.receipts));
    this.changes = new Map(copy(snapshot.changes));
    this.lastSeq = snapshot.lastSeq;
    this.policy = copy(snapshot.policy ?? {});
    this.policyRev = snapshot.policyRev ?? 0;
    this.chainHead = snapshot.chainHead;
    this.blobs = new Map(
      snapshot.blobs.map(([hash, blob]) => [
        hash,
        {
          ...blob,
          chunks: new Map(blob.chunks.map(([n, data]) => [n, Buffer.from(data, "base64")])),
        },
      ])
    );
  }
}
module.exports = {
  FakeServer,
  createFakeServer: (options) => new FakeServer(options),
  contentHash,
  pgJson,
  jsonbSize,
};

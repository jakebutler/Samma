const { isUuid } = require("./ids");
const { hashJson } = require("./canonicalJson");
const { projectOrigin } = require("./transport/httpTransport");

function optionalModule(path) {
  try {
    return require(path);
  } catch (e) {
    if (e.code === "MODULE_NOT_FOUND" && e.message.startsWith(`Cannot find module '${path}'`))
      return null;
    throw e;
  }
}
function fail(code) {
  throw Object.assign(new Error(code), { code });
}
function ok(reply) {
  if (reply?.code === "hash_mismatch") fail("digest_mismatch");
  if (reply?.status !== "ok") fail(reply?.status || "move_conflict");
  return reply;
}
function errorCode(e) {
  switch (e.code || e.message) {
    case "not_empty":
    case "library_exists":
      return "move_target_not_empty";
    case "not_owner":
      return "move_not_owner";
    case "mismatch":
    case "digest_mismatch":
    case "payload_hash_mismatch":
      return "move_digest_mismatch";
    case "network":
    case "paused":
    case "refresh_failed":
    case "refused_device":
      return "move_unreachable";
    case "rate_limited":
    case "library_full":
    case "upgrade_needed":
    case "move_repair_needed":
      return e.code || e.message;
    default:
      return "move_conflict";
  }
}

function registeredKinds() {
  const registry = optionalModule("./payloads");
  return registry?.kinds || registry?.registry || [];
}
const stored = (entry) => entry.state === "stored" || entry.stored === true;
async function payloadDigest(kind, endpoint) {
  if (kind.digest) return kind.digest(endpoint);
  const entries = [];
  for await (const entry of kind.list(endpoint)) entries.push(entry);
  entries.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return {
    digest: hashJson(entries.map(({ key, size, hash }) => [key, size, hash])),
    allStored: entries.every(stored),
  };
}

// Updating the binding fires sync_generation_update, fencing late source replies.
// In particular, leave epoch alone: the first target hello must verify our chain.
function switchBinding(db, previous, next, backend) {
  if (
    next.library_id !== previous.library_id ||
    !isUuid(next.instance_id) ||
    !isUuid(next.device_id) ||
    next.instance_id === previous.instance_id
  )
    fail("move_conflict");
  const updated = db
    .prepare(
      `UPDATE sync_binding SET instance_id=?, device_id=?, backend=?
    WHERE library_id=? AND instance_id=? AND device_id=? AND generation=? AND state='active'`
    )
    .run(
      next.instance_id,
      next.device_id,
      JSON.stringify(backend),
      previous.library_id,
      previous.instance_id,
      previous.device_id,
      previous.generation
    );
  if (!updated.changes) fail("binding_changed");
}

function createMoveController({
  db,
  secret,
  client,
  source,
  sync,
  switched,
  changed,
  deviceName,
  cloud,
  migrationVersion,
  stopped = () => false,
  payloadKinds = registeredKinds(),
  purgeAttachments = optionalModule("./attachments")?.purgeMovedAttachments,
}) {
  const movable = payloadKinds.filter((kind) => kind.movable === true);
  const binding = () => db.prepare("SELECT * FROM sync_binding").get();
  function read() {
    const row = db.prepare("SELECT * FROM sync_moves LIMIT 1").get();
    return row && { ...row, target: JSON.parse(row.target), step: JSON.parse(row.step) };
  }
  function save(m) {
    db.prepare(
      `INSERT OR REPLACE INTO sync_moves
      (move_id,direction,state,target,step,cutoff_seq,digest,error,started_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?)`
    ).run(
      m.move_id,
      m.direction,
      m.state,
      JSON.stringify(m.target),
      JSON.stringify(m.step),
      m.cutoff_seq ?? null,
      m.digest ?? null,
      m.error ?? null,
      m.started_at,
      Date.now()
    );
  }
  function status() {
    const m = read();
    if (!m) return null;
    const { target, step, state } = m;
    const mover = step.role === "mover";
    return {
      id: m.move_id,
      role: step.role,
      state,
      direction: m.direction,
      target: {
        mode: target.mode,
        region: target.region || null,
        libraryName: target.libraryName || null,
      },
      progress: { copied: step.copied || 0, total: step.total || 0 },
      verified: !!step.verified,
      pendingDevices: step.pendingDevices || [],
      error: m.error,
      canCancel:
        mover &&
        !step.cancelling &&
        !["activated", "finished", "switched", "aborted"].includes(state),
      canDeleteSource:
        mover && !!step.verified && ["finished", "switched"].includes(state) && !step.purged,
    };
  }
  function cleanup() {
    for (const key of [
      "move-session",
      "move-invites",
      "move-source",
      "move-management",
      "move-management-oauth",
      "move-setup-invite",
      "move-repair",
    ])
      secret(key).forget();
    db.exec("DELETE FROM sync_moves; DELETE FROM sync_setup");
  }
  function dismiss() {
    if (!["aborted", "switched"].includes(status()?.state)) fail("move_in_progress");
    db.transaction(cleanup)();
    changed();
  }
  function begin(target, role, moveId) {
    const b = binding();
    if (b?.state !== "active") fail("binding_required");
    if (read() && !["switched", "aborted"].includes(status().state)) fail("move_in_progress");
    const backend = JSON.parse(b.backend);
    if (role === "mover" && backend.mode === "cloud" && !backend.cloudOwner) fail("move_not_owner");
    if (!["own", "cloud"].includes(target?.mode)) fail("invalid_answer");
    if (role === "mover" && target.mode === "cloud" && !cloud) fail("cloud_unconfigured");
    if (
      role === "mover" &&
      target.mode === "own" &&
      !["americas", "apac", "emea"].includes(target.region)
    )
      fail("invalid_region");
    const m = {
      move_id: moveId,
      direction: target.mode === "cloud" ? "to_cloud" : "to_own",
      state: role === "mover" ? "preparing" : "moved",
      started_at: Date.now(),
      target: {
        mode: target.mode,
        region: target.mode === "cloud" ? "us-east-1" : target.region,
        libraryName: (role === "follower" && target.library_name) || backend.libraryName || "Samma",
      },
      step: {
        role,
        name: "setup",
        libraryId: b.library_id,
        deviceId: b.device_id,
        sourceBackend: {
          url: backend.url,
          publishableKey: backend.publishableKey,
          mode: backend.mode || "own",
        },
        source: { mode: backend.mode || "own", instance_id: b.instance_id, url: backend.url },
      },
    };
    db.transaction(() => {
      cleanup();
      save(m);
    })();
    changed();
    return m;
  }
  function prepared({ binding: dest, backend }) {
    const m = read();
    if (!m || m.state !== "preparing" || m.step.name !== "setup") fail("move_conflict");
    if (
      ![dest.library_id, dest.device_id, dest.instance_id].every(isUuid) ||
      dest.instance_id === m.step.source.instance_id ||
      backend.url === m.step.source.url
    )
      fail("move_conflict");
    m.target = { ...m.target, ...backend, migrationVersion };
    Object.assign(m.step, {
      name: "adopt",
      dest: {
        instance_id: dest.instance_id,
        device_id: dest.device_id,
        library_id: dest.library_id,
        epoch: dest.epoch,
      },
    });
    save(m);
    changed();
  }

  function check(m, generation) {
    if (stopped()) fail("binding_changed");
    const b = binding();
    if (
      b?.state !== "active" ||
      b.library_id !== m.step.libraryId ||
      b.device_id !== m.step.deviceId ||
      b.instance_id !== m.step.source.instance_id ||
      (generation != null && b.generation !== generation)
    )
      fail("binding_changed");
    return b;
  }
  function switchTo(m, b) {
    db.transaction(() => {
      switchBinding(db, b, m.step.dest, m.target);
      const next = secret("move-session").get();
      if (!next) fail("refresh_failed");
      if (m.step.role === "mover") secret("move-source").set(secret("device-session").get());
      secret("device-session").set(next);
      for (const key of ["management", "management-oauth"]) {
        const token = secret("move-" + key).get();
        if (m.target.care && token) secret(key).set(token);
        else secret(key).forget();
        secret("move-" + key).forget();
      }
      for (const key of ["move-session", "move-invites", "move-repair", "pair-link"])
        secret(key).forget();
      db.exec("DELETE FROM sync_setup");
      m.state = "switched";
      m.step.name = "done";
      m.error = null;
      save(m);
    })();
    switched({ ...binding(), backend: m.target });
    changed();
  }

  // Each page is replayable. In particular, do not advance the cursor until
  // both arrays have been accepted, even when the page contains only history.
  async function copyPage(m, from, to) {
    const s = m.step,
      moveId = m.move_id;
    const limit = s.limit || 500;
    const page = ok(
      await from.moveExport({ moveId, epoch: s.epoch, afterSeq: s.afterSeq || 0, limit })
    );
    const end = page.next_after_seq ?? m.cutoff_seq;
    if (
      end > m.cutoff_seq ||
      end < (s.afterSeq || 0) ||
      (page.next_after_seq != null && end === (s.afterSeq || 0)) ||
      page.changes.length !== end - (s.afterSeq || 0) ||
      page.changes.some((c, i) => c.seq !== (s.afterSeq || 0) + i + 1)
    )
      fail("digest_mismatch");
    check(m);
    const reply = await to.moveImport({ moveId, items: page.items, changes: page.changes });
    if (reply.status === "too_large" && limit > 1) {
      s.limit = Math.floor(limit / 2);
      return;
    }
    ok(reply);
    s.copied = (s.copied || 0) + page.items.length;
    s.afterSeq = end;
    if (page.next_after_seq == null) s.name = "receipts";
  }
  async function copyBlob(m, from, to) {
    const s = m.step,
      moveId = m.move_id;
    const { blobs, next_after_hash } = ok(
      await from.moveBlobs({ epoch: s.epoch, moveId, afterHash: s.afterHash || null, limit: 1 })
    );
    if (!blobs.length) {
      s.name = "payloads";
      return;
    }
    const { hash, size, chunk_count: chunkCount } = blobs[0];
    const start = s.chunk || 0;
    check(m);
    const reply = ok(await from.getBlob({ epoch: s.epoch, hash, fromChunk: start, maxChunks: 2 }));
    if (
      reply.size !== size ||
      reply.chunk_count !== chunkCount ||
      !reply.chunks.length ||
      reply.chunks.some((c, i) => c.n !== start + i)
    )
      fail("digest_mismatch");
    check(m);
    ok(await to.movePutBlobChunks({ moveId, hash, size, chunkCount, chunks: reply.chunks }));
    s.chunk = start + reply.chunks.length;
    if (s.chunk === chunkCount) {
      s.chunk = 0;
      s.afterHash = hash;
      if (!next_after_hash) s.name = "payloads";
    }
  }
  async function payloads(m, from, to, verify) {
    const common = { libraryId: m.step.libraryId, checkBinding: () => check(m) };
    const src = { ...common, transport: from, epoch: m.step.epoch };
    const dest = { ...common, transport: to, epoch: m.step.dest.epoch };
    for (const kind of movable) {
      if (verify) {
        const a = await payloadDigest(kind, src);
        check(m);
        const b = await payloadDigest(kind, dest);
        if (a.digest !== b.digest || !b.allStored) fail("digest_mismatch");
        continue;
      }
      // The destination's stored inventory is itself a durable checkpoint.
      const keys = new Set();
      for await (const entry of kind.list(dest)) if (stored(entry)) keys.add(entry.key);
      for await (const entry of kind.list(src)) {
        if (cancelRequested) return;
        if (keys.has(entry.key)) continue;
        check(m);
        const bytes = await kind.read({ ...src, key: entry.key, entry });
        check(m);
        await kind.write({ ...dest, entry, bytes });
      }
    }
  }

  async function checkTarget(m, to) {
    const s = m.step;
    const hello = ok(await to.hello(s.dest.epoch, {}));
    check(m);
    if (
      hello.instance_id !== s.dest.instance_id ||
      hello.device_id !== s.dest.device_id ||
      ![s.dest.library_id, s.libraryId].includes(hello.library_id)
    )
      fail("move_conflict");
    if (!(hello.schema_version >= 12)) fail("upgrade_needed");
  }
  async function advance(m, from, to) {
    const s = m.step,
      moveId = m.move_id;
    const args = { moveId, epoch: s.epoch };
    const target = { mode: m.target.mode, instance_id: s.dest.instance_id, url: m.target.url };
    switch (s.name) {
      case "adopt": {
        await checkTarget(m, to);
        const adopted = ok(
          await to.moveAdopt({ moveId, libraryId: s.libraryId, source: s.source })
        );
        if (adopted.library_id !== s.libraryId || adopted.device_id !== s.dest.device_id)
          fail("move_conflict");
        Object.assign(s.dest, { library_id: s.libraryId, epoch: adopted.epoch });
        s.name = "drain";
        break;
      }
      case "drain": {
        const result = await sync();
        if (
          ![
            "quiet",
            "ok",
            "inbox_pending",
            "outbound_held",
            "library_full",
            "writer_too_old",
          ].includes(result.status)
        )
          fail(result.status);
        s.beforeFreeze = check(m).epoch;
        s.name = "freeze";
        break;
      }
      case "freeze": {
        const frozen = ok(await from.moveFreeze({ epoch: s.beforeFreeze, moveId, target }));
        s.epoch = frozen.epoch;
        s.chainHead = frozen.chain_head;
        m.cutoff_seq = frozen.cutoff_seq;
        m.state = "frozen";
        s.name = "cutoff";
        break;
      }
      case "cutoff": {
        const digest = ok(await from.moveDigest(args));
        if (digest.cutoff_seq !== m.cutoff_seq || !/^[0-9a-f]{64}$/.test(digest.digest))
          fail("digest_mismatch");
        s.total = digest.items;
        s.blobs = digest.blobs;
        // The library's policy travels with it. Clients keep their stored revision.
        if (
          !digest.policy ||
          typeof digest.policy !== "object" ||
          !Number.isSafeInteger(digest.policy_rev)
        )
          fail("digest_mismatch");
        s.policy = digest.policy;
        s.policyRev = digest.policy_rev;
        m.digest = digest.digest;
        m.state = "copying";
        s.name = "items";
        break;
      }
      case "items":
        await copyPage(m, from, to);
        break;
      case "receipts": {
        const { receipts } = ok(await from.moveReceipts(args));
        check(m);
        ok(await to.moveImportReceipts({ moveId, receipts }));
        s.name = "blobs";
        break;
      }
      case "blobs":
        await copyBlob(m, from, to);
        break;
      case "payloads":
        await payloads(m, from, to, false);
        m.state = "verifying";
        s.name = "verify";
        break;
      case "verify": {
        const result = ok(await to.moveDigestTarget({ moveId }));
        if (
          result.digest !== m.digest ||
          result.cutoff_seq !== m.cutoff_seq ||
          result.items !== s.total ||
          s.copied !== s.total ||
          result.blobs !== s.blobs
        )
          fail("digest_mismatch");
        await payloads(m, from, to, true);
        s.verified = true;
        s.name = "devices";
        break;
      }
      case "devices": {
        const devices = await from.listDevices();
        s.pendingDevices = devices
          .filter((d) => d.device_id !== s.deviceId)
          .map((d) => ({ id: d.device_id, name: d.name }));
        s.expires = new Date(Date.now() + 30 * 86400000).toISOString();
        s.name = "invites";
        break;
      }
      case "invites": {
        // A retry replaces outstanding codes. Commit the response to the
        // encrypted store before ever attempting activation.
        const deviceIds = s.pendingDevices.map((d) => d.id);
        const { invites } = ok(await to.moveCreateInvites({ moveId, deviceIds }));
        if (deviceIds.some((id) => !invites?.[id])) fail("move_conflict");
        check(m);
        secret("move-invites").set(JSON.stringify(invites));
        s.name = "activate";
        break;
      }
      case "activate":
        // A restart may have separated verification and activation. Once the
        // target accepts writes again its live inventory can legitimately differ.
        if (movable.length && ok(await to.moveStatus({ moveId })).state !== "activated")
          await payloads(m, from, to, true);
        check(m);
        if (cancelRequested) return;
        ok(
          await to.moveActivate({
            moveId,
            sourceDigest: m.digest,
            cutoffSeq: m.cutoff_seq,
            chainHead: s.chainHead,
            epoch: s.epoch,
            policy: s.policy,
            policyRev: s.policyRev,
          })
        );
        m.state = "activated";
        s.name = "finish";
        break;
      case "finish": {
        const movedTo = {
          ...target,
          move_id: moveId,
          publishable_key: m.target.publishableKey,
          region: m.target.region || null,
          library_name: m.target.libraryName || null,
          invites: JSON.parse(secret("move-invites").get()),
          invites_expire_at: s.expires,
        };
        if (!movedTo.invites) fail("move_conflict");
        ok(await from.moveFinish({ ...args, movedTo }));
        m.state = "finished";
        s.name = "switch";
        break;
      }
      default:
        fail("move_conflict");
    }
  }

  let cancelRequested = false;
  function requestCancel() {
    const m = read();
    if (!status()?.canCancel) fail("move_conflict");
    cancelRequested = true;
    m.step.cancelling = true;
    save(m);
    changed();
  }
  async function undo(m, from, to) {
    const s = m.step,
      moveId = m.move_id;
    if (s.name !== "setup" && !s.cancelledTarget) {
      await checkTarget(m, to);
      const result = await to.moveStatus({ moveId });
      check(m);
      if (result.status !== "not_found") {
        ok(result);
        if (result.role !== "target") fail("move_conflict");
        const reply =
          result.state === "activated"
            ? { status: "already_activated" }
            : await to.moveCancel({ moveId });
        if (reply.status === "already_activated") {
          // Lost activation reply. From here the only safe recovery is forward.
          s.cancelling = cancelRequested = false;
          s.verified = true;
          m.state = "activated";
          s.name = "finish";
          return;
        }
        ok(reply);
      }
      s.cancelledTarget = true;
      return;
    }
    if (s.beforeFreeze != null) {
      const result = await from.moveStatus({ moveId });
      check(m);
      if (result.status !== "not_found") {
        ok(result);
        if (result.role !== "source" || !["aborted", "frozen"].includes(result.state))
          fail("move_conflict");
        if (result.state === "frozen") {
          const epoch = s.epoch ?? ok(await from.hello(s.beforeFreeze, {})).epoch;
          check(m);
          ok(await from.moveAbort({ moveId, epoch }));
        }
      }
    }
    m.state = "aborted";
    s.cancelling = cancelRequested = false;
    s.verified = false;
    s.pendingDevices = [];
  }
  async function resume() {
    const m = read();
    if (!m || m.step.role !== "mover" || ["switched", "aborted"].includes(m.state)) return;
    const from = source();
    const to = m.step.dest && client(m.target, "move-session");
    while (!["switched", "aborted"].includes(m.state)) {
      const b = check(m);
      if (["activated", "finished"].includes(m.state)) m.step.cancelling = cancelRequested = false;
      else if (cancelRequested) m.step.cancelling = true;
      const draining = m.step.name === "drain";
      try {
        if (m.step.cancelling) await undo(m, from, to);
        else if (m.step.name === "setup") return;
        else if (m.state === "finished") return switchTo(m, b);
        else await advance(m, from, to);
        check(m, draining ? undefined : b.generation);
        m.error = null;
      } catch (e) {
        if (stopped() || e.code === "binding_changed") return;
        const persisted = read();
        persisted.error = errorCode(e);
        if (e.code === "digest_mismatch" && persisted.step.name === "activate") {
          persisted.step.verified = false;
          persisted.step.name = "verify";
        }
        save(persisted);
        changed();
        return;
      }
      if (cancelRequested && !["activated", "finished"].includes(m.state)) m.step.cancelling = true;
      if (m.state === "aborted")
        db.transaction(() => {
          cleanup();
          save(m);
        })();
      else save(m);
      changed();
    }
  }

  async function follow(pointer, repair) {
    const b = binding();
    let m = read();
    if (!m || m.move_id !== pointer?.move_id) {
      if (!isUuid(pointer?.move_id)) fail("move_repair_needed");
      m = begin(pointer, "follower", pointer.move_id);
    }
    if (m.step.role !== "follower") fail("move_conflict");
    try {
      check(m, b.generation);
      const saved = secret("move-repair").get();
      const invite = repair || (saved && JSON.parse(saved));
      const code = invite?.code || pointer.invites?.[b.device_id];
      if (
        !code ||
        !isUuid(pointer.instance_id) ||
        pointer.instance_id === b.instance_id ||
        (invite && invite.url !== pointer.url) ||
        (pointer.mode === "cloud" && cloud?.url !== pointer.url) ||
        (!invite &&
          !secret("move-session").get() &&
          !(Date.parse(pointer.invites_expire_at) > Date.now()))
      )
        fail("move_repair_needed");
      if (repair && repair.code !== JSON.parse(saved || "null")?.code) {
        secret("move-session").forget();
        secret("move-repair").set(JSON.stringify(repair));
      }
      const backend = {
        mode: pointer.mode,
        url: projectOrigin(pointer.url),
        publishableKey: pointer.publishable_key,
        libraryName: pointer.library_name || "Samma",
        region: pointer.region || null,
        migrationVersion,
      };
      const to = client(backend, "move-session");
      if (!secret("move-session").get()) await to.signup(code);
      check(m, b.generation);
      const dest = await to.redeem(code, deviceName);
      if (dest.instance_id !== pointer.instance_id || dest.library_id !== b.library_id)
        fail("move_repair_needed");
      check(m, b.generation);
      const hello = ok(await to.hello(b.epoch, {}, b.cursor, b.chain));
      if (
        hello.instance_id !== dest.instance_id ||
        hello.library_id !== b.library_id ||
        hello.device_id !== dest.device_id ||
        (hello.state !== "moved" && !hello.cursor_ok)
      )
        fail("move_repair_needed");
      check(m, b.generation);
      m.target = backend;
      m.step.dest = {
        library_id: dest.library_id,
        device_id: dest.device_id,
        instance_id: dest.instance_id,
      };
      m.step.verified = true;
      switchTo(m, b);
    } catch (e) {
      if (stopped() || e.code === "binding_changed") return;
      m.error = ["network", "paused", "rate_limited"].includes(e.code)
        ? "move_unreachable"
        : "move_repair_needed";
      m.state = m.error === "move_repair_needed" ? m.error : "moved";
      save(m);
      changed();
    }
  }

  async function refreshPending() {
    const m = read();
    if (!status()?.canDeleteSource || m.state !== "switched" || !m.step.pendingDevices.length)
      return;
    const result = ok(await source().moveStatus({ moveId: m.move_id }));
    if (stopped() || read()?.move_id !== m.move_id || !Array.isArray(result.pending_device_ids))
      return;
    m.step.pendingDevices = m.step.pendingDevices.filter((d) =>
      result.pending_device_ids.includes(d.id)
    );
    save(m);
  }
  async function deleteSource(confirm) {
    if (confirm !== true && confirm !== "DELETE") fail("confirmation_required");
    const m = read();
    if (!status()?.canDeleteSource || m.state !== "switched" || binding()?.state !== "active")
      fail("move_conflict");
    const transport = client(m.step.sourceBackend, "move-source");
    try {
      ok(await transport.movePurge({ moveId: m.move_id, confirm: true }));
      if (purgeAttachments) {
        const result = await purgeAttachments({ transport, epoch: m.step.epoch });
        if (result) ok(result);
      }
      m.step.purged = true;
      m.error = null;
    } catch (e) {
      m.error = errorCode(e);
    }
    if (stopped() || read()?.move_id !== m.move_id) return;
    db.transaction(() => {
      if (m.step.purged) secret("move-source").forget();
      save(m);
    })();
    changed();
  }
  return {
    status,
    begin,
    prepared,
    resume,
    requestCancel,
    follow,
    refreshPending,
    deleteSource,
    dismiss,
    staging() {
      const m = read();
      return m?.state === "preparing" && m.step.name === "setup";
    },
    cancelling: () => !!read()?.step.cancelling,
  };
}
module.exports = { createMoveController, switchBinding };

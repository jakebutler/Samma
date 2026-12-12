function networkError(cause) {
  return Object.assign(new Error("Sync connection failed", { cause }), { code: "network" });
}

function createPgTransport({
  pool,
  authUserId,
  sessionId,
  amr,
  isAnonymous,
  storage,
  timeoutMs = 30000,
}) {
  // The pool also enforces the acquisition deadline when all clients are busy.
  if (pool.options) {
    pool.options.connectionTimeoutMillis = timeoutMs;
    pool.options.query_timeout = timeoutMs;
    pool.options.statement_timeout = timeoutMs;
  }
  const claims = JSON.stringify({
    sub: authUserId,
    session_id: sessionId,
    amr,
    is_anonymous: isAnonymous,
    role: "authenticated",
  });
  let loseReply = false;

  async function call(name, args) {
    let client;
    try {
      client = await pool.connect();
    } catch (error) {
      throw networkError(error);
    }

    const query = (text, values) => client.query({ text, values, query_timeout: timeoutMs });
    let discard = false;
    try {
      await query("begin");
      await query("set local role authenticated");
      await query(
        "select set_config('request.jwt.claims', $1, true), set_config('statement_timeout', $2, true)",
        [claims, String(timeoutMs)]
      );
      const params = args.map((_, i) => `$${i + 1}`).join(", ");
      const { rows } = await query(`select public.samma_${name}(${params}) as result`, args);
      await query("commit");
      if (loseReply) {
        loseReply = false;
        throw networkError(new Error("Lost reply after commit"));
      }
      return rows[0].result;
    } catch (error) {
      if (error.code === "network") throw error;
      if (error.message === "Query read timeout" || error.code === "57014") {
        discard = true;
        throw networkError(error);
      }
      try {
        await query("rollback");
      } catch {
        discard = true;
      }
      if (!error.severity || /^08|^57P0[123]$/.test(error.code)) throw networkError(error);
      if (error.message === "samma:not_owner")
        throw Object.assign(new Error("not_owner"), { code: "not_owner" });
      if (error.message === "samma:invalid_invite")
        throw Object.assign(new Error("invalid_invite"), { code: "invalid_invite" });
      throw error;
    } finally {
      client.release(discard);
    }
  }

  return {
    loseNextReplyAfterCommit() {
      loseReply = true;
    },
    listDevices: () => call("devices", []),
    redeem: (code, name) => call("redeem_invite", [code, name]),
    hello: (epoch, device, cursor = null, chain = null) =>
      call("hello", [epoch, JSON.stringify(device), cursor, chain]),
    setPolicy: ({ epoch, expectedRev, policy }) =>
      call("set_policy", [epoch, expectedRev, JSON.stringify(policy)]),
    push: ({ epoch, writerId, writerVersion, batchNo, requestHash, items }) =>
      call("push", [epoch, writerId, writerVersion, batchNo, requestHash, JSON.stringify(items)]),
    pull: ({ epoch, cursor, maxItems = 500, maxBytes = 4000000 }) =>
      call("pull", [epoch, cursor, maxItems, maxBytes]),
    attachmentReserve: ({ epoch, hash, size, mime }) =>
      call("attachment_reserve", [epoch, hash, size, mime]),
    attachmentStored: ({ epoch, hash }) => call("attachment_stored", [epoch, hash]),
    attachmentInventory: ({ epoch, afterHash = null, limit = 1000 }) =>
      call("attachment_inventory", [epoch, afterHash, limit]),
    attachmentGc: ({ epoch, graceSeconds = 604800 }) =>
      call("attachment_gc", [epoch, graceSeconds]),
    attachmentForget: ({ epoch, hash }) => call("attachment_forget", [epoch, hash]),
    attachmentPurgeMoved: ({ epoch }) => call("attachment_purge_moved", [epoch]),
    // Postgres has no Storage HTTP endpoint. Inject the device's Storage
    // transport for simulations rather than bypassing policies with SQL.
    ...Object.fromEntries(
      [
        "createAttachmentUpload",
        "headAttachmentUpload",
        "patchAttachmentUpload",
        "getAttachment",
        "deleteAttachment",
      ].map((method) => [
        method,
        (args) => (storage ? storage[method](args) : { status: "storage_unavailable" }),
      ])
    ),
    putBlobChunks: ({ epoch, hash, size, chunkCount, chunks }) =>
      call("put_blob_chunks", [epoch, hash, size, chunkCount, JSON.stringify(chunks)]),
    getBlob: ({ epoch, hash, fromChunk = 0, maxChunks = 4 }) =>
      call("get_blob", [epoch, hash, fromChunk, maxChunks]),
    inventory: ({ epoch, afterId = null, limit = 1000 }) =>
      call("inventory", [epoch, afterId, limit]),
    moveFreeze: ({ epoch, moveId, target }) =>
      call("move_freeze", [epoch, moveId, JSON.stringify(target)]),
    moveExport: ({ epoch, moveId, afterSeq, limit = 500 }) =>
      call("move_export", [epoch, moveId, afterSeq, limit]),
    moveReceipts: ({ epoch, moveId }) => call("move_receipts", [epoch, moveId]),
    moveBlobs: ({ epoch, moveId, afterHash = null, limit = 500 }) =>
      call("move_blobs", [epoch, moveId, afterHash, limit]),
    moveDigest: ({ epoch, moveId }) => call("move_digest", [epoch, moveId]),
    moveFinish: ({ epoch, moveId, movedTo }) =>
      call("move_finish", [epoch, moveId, JSON.stringify(movedTo)]),
    moveAbort: ({ epoch, moveId }) => call("move_abort", [epoch, moveId]),
    movePurge: ({ moveId, confirm }) => call("move_purge", [moveId, confirm]),
    moveAdopt: ({ moveId, libraryId, source }) =>
      call("move_adopt", [moveId, libraryId, JSON.stringify(source)]),
    moveImport: ({ moveId, items, changes }) =>
      call("move_import", [moveId, JSON.stringify(items), JSON.stringify(changes)]),
    moveImportReceipts: ({ moveId, receipts }) =>
      call("move_import_receipts", [moveId, JSON.stringify(receipts)]),
    movePutBlobChunks: ({ moveId, hash, size, chunkCount, chunks }) =>
      call("move_put_blob_chunks", [moveId, hash, size, chunkCount, JSON.stringify(chunks)]),
    moveDigestTarget: ({ moveId }) => call("move_digest_target", [moveId]),
    moveCreateInvites: ({ moveId, deviceIds }) => call("move_create_invites", [moveId, deviceIds]),
    moveActivate: ({ moveId, sourceDigest, cutoffSeq, chainHead, epoch, policy, policyRev }) =>
      call("move_activate", [
        moveId,
        sourceDigest,
        cutoffSeq,
        chainHead,
        epoch,
        policy === undefined ? null : JSON.stringify(policy),
        policyRev ?? null,
      ]),
    moveCancel: ({ moveId }) => call("move_cancel", [moveId]),
    moveStatus: ({ moveId }) => call("move_status", [moveId]),
  };
}

module.exports = { createPgTransport };

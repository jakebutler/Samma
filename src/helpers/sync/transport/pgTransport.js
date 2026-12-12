function networkError(cause) {
  return Object.assign(new Error("Sync connection failed", { cause }), { code: "network" });
}

function createPgTransport({ pool, authUserId, sessionId, storage, timeoutMs = 30000 }) {
  // The pool also enforces the acquisition deadline when all clients are busy.
  if (pool.options) {
    pool.options.connectionTimeoutMillis = timeoutMs;
    pool.options.query_timeout = timeoutMs;
    pool.options.statement_timeout = timeoutMs;
  }
  const claims = JSON.stringify({ sub: authUserId, session_id: sessionId, role: "authenticated" });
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
      throw error;
    } finally {
      client.release(discard);
    }
  }

  return {
    loseNextReplyAfterCommit() {
      loseReply = true;
    },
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
  };
}

module.exports = { createPgTransport };

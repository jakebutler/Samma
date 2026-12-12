const { isUuid } = require("../ids");
const { validHash, MAX_SIZE } = require("../adapters/attachment");
const bucket = "samma-attachments";
const tusPath = "/storage/v1/upload/resumable";
function objectName({ libraryId, hash }) {
  if (!isUuid(libraryId) || !validHash(hash)) throw syncError("invalid_attachment_path");
  return libraryId + "/" + hash;
}

function syncError(code) {
  return Object.assign(new Error(code), { code });
}

function projectOrigin(value) {
  if (typeof value !== "string" || !/^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(value))
    throw syncError("invalid_project_url");
  return value;
}

function createHttpTransport({
  url,
  publishableKey,
  sessions,
  minSchemaVersion = 0,
  appVersion,
  fetch: request = globalThis.fetch,
}) {
  const origin = projectOrigin(url);
  let accessToken;
  let refreshing;

  async function post(path, payload, bearer) {
    let response;
    let data;
    try {
      response = await request(origin + path, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(30000),
        headers: {
          apikey: publishableKey,
          "Content-Type": "application/json",
          ...(bearer && { Authorization: "Bearer " + bearer }),
        },
        body: JSON.stringify(payload),
      });
      if (response.status !== 540) data = await response.json().catch(() => null);
    } catch {
      throw syncError("network");
    }
    if (!response.ok) {
      if (data?.status === "account_delete_pending") throw syncError("account_delete_pending");
      if (
        [data?.msg, data?.message].some(
          (message) => typeof message === "string" && message.includes("samma:enrollment_closed")
        )
      )
        throw syncError("enrollment_closed");
      if (data?.message === "samma:library_erased") throw syncError("library_erased");
      if (data?.message === "samma:not_owner") throw syncError("not_owner");
      if (data?.message === "samma:device_limit") throw syncError("device_limit");
      if (response.status === 429) throw syncError("rate_limited");
      if (path === "/auth/v1/verify" && [400, 401, 403, 422].includes(response.status))
        throw syncError("invalid_code");
    }
    if (data?.status === "rate_limited") throw syncError(data.status);
    if (response.status === 540) throw syncError("paused");
    if (data?.message === "samma:not_a_device") throw syncError("refused_device");
    if (
      !response.ok &&
      (data?.message === "samma:invalid_invite" || data?.msg === "samma:invite_required")
    )
      throw syncError("invalid_invite");
    if (response.status === 401) throw syncError("unauthorized");
    if (!response.ok) {
      if (response.status >= 500) throw syncError("network");
      throw syncError(path.startsWith("/auth/") ? "auth_refused" : "rpc_refused");
    }
    if (data == null) throw syncError("invalid_response");
    return data;
  }

  async function saveSession(session) {
    if (!session.access_token || !session.refresh_token) throw syncError("invalid_session");
    await sessions.set(session.refresh_token);
    accessToken = session.access_token;
    return accessToken;
  }

  async function refresh() {
    if (!refreshing) {
      refreshing = (async () => {
        const token = await sessions.get();
        if (!token) throw syncError("refresh_failed");
        try {
          return await saveSession(
            await post("/auth/v1/token?grant_type=refresh_token", { refresh_token: token })
          );
        } catch (error) {
          if (["auth_refused", "unauthorized"].includes(error.code))
            throw syncError("refresh_failed");
          throw error;
        }
      })().finally(() => {
        refreshing = null;
      });
    }
    return refreshing;
  }

  async function rpc(name, args = {}) {
    return authenticated("/rest/v1/rpc/samma_" + name, args);
  }

  function authenticated(path, args) {
    return withToken((token) => post(path, args, token));
  }

  async function withToken(send) {
    const token = accessToken || (await refresh());
    try {
      return await send(token);
    } catch (error) {
      if (error.code !== "unauthorized") throw error;
      const replacement = accessToken !== token ? accessToken : await refresh();
      try {
        return await send(replacement);
      } catch (retryError) {
        if (retryError.code === "unauthorized") throw syncError("refresh_failed");
        throw retryError;
      }
    }
  }

  // A Location from a TUS response is persisted across restarts. Never send
  // the session to a redirect, a different project, or a non-upload endpoint.
  function uploadUrl(value) {
    if (!value) throw syncError("invalid_upload_url");
    const url = new URL(value, origin);
    if (
      url.origin !== origin ||
      url.username ||
      url.password ||
      !url.pathname.startsWith(tusPath + "/")
    )
      throw syncError("invalid_upload_url");
    return url.href;
  }
  function storage(url, method, headers = {}, body, limit = MAX_SIZE) {
    return withToken(async (token) => {
      let response;
      try {
        response = await request(url, {
          method,
          redirect: "error",
          signal: AbortSignal.timeout(30000),
          headers: { apikey: publishableKey, Authorization: "Bearer " + token, ...headers },
          body,
        });
      } catch {
        throw syncError("network");
      }
      if (response.status === 401) throw syncError("unauthorized");
      if (response.status === 540) throw syncError("paused");
      if (response.status >= 500) throw syncError("network");
      if (!response.ok) {
        const code = {
          404: "not_found",
          410: "not_found",
          409: "already_exists",
          413: "413",
          429: "429",
        }[response.status];
        return { status: code || "storage_refused" };
      }
      if (method === "POST")
        return { status: "ok", url: uploadUrl(response.headers.get("location")) };
      if (method === "PATCH" || method === "HEAD") {
        const offset = response.headers.get("upload-offset");
        if (!/^\d+$/.test(offset)) throw syncError("invalid_upload_offset");
        return { status: "ok", offset: Number(offset) };
      }
      if (method === "DELETE") return { status: "ok" };
      // Cap the actual stream even when Content-Length is absent or false.
      const chunks = [];
      let size = 0;
      try {
        for await (const chunk of response.body) {
          size += chunk.length;
          if (size > limit) return { status: "attachment_size_mismatch" };
          chunks.push(chunk);
        }
      } catch {
        throw syncError("network");
      }
      return { status: "ok", bytes: Buffer.concat(chunks) };
    });
  }
  const tus = { "Tus-Resumable": "1.0.0", "x-upsert": "false" };
  return {
    requestCode: (email) =>
      post("/auth/v1/otp", { email, create_user: true }).then(() => undefined),
    async verifyCode(email, token) {
      if (typeof token !== "string" || !/^\d{6}$/.test(token)) throw syncError("invalid_code");
      await saveSession(await post("/auth/v1/verify", { email, token, type: "email" }));
    },
    cloudEnroll: (name) => rpc("cloud_enroll", { p_device: { name, app_version: appVersion } }),
    async deleteCloud(deleteAccount = false) {
      const result = await authenticated("/functions/v1/samma-cloud-delete", {
        confirm: true,
        delete_account: deleteAccount,
      });
      if (result.status !== "erased") throw syncError("rpc_refused");
    },
    async signup(code) {
      await saveSession(await post("/auth/v1/signup", { data: { samma_invite: code } }));
    },
    redeem: (code, name) => rpc("redeem_invite", { p_code: code, p_name: name }),
    createInvite: () => rpc("create_invite"),
    listDevices: () => rpc("devices"),
    removeDevice: (id) => rpc("remove_device", { p_device_id: id }),
    async hello(epoch, device, cursor = null, chain = null) {
      const response = await rpc("hello", {
        p_epoch: epoch,
        p_device: { ...device, ...(appVersion && { app_version: appVersion }) },
        p_cursor: cursor,
        p_chain: chain,
      });
      if (
        response.status === "ok" &&
        minSchemaVersion &&
        !(response.schema_version >= minSchemaVersion)
      )
        return { status: "upgrade_needed" };
      return response;
    },
    setPolicy: ({ epoch, expectedRev, policy }) =>
      rpc("set_policy", { p_epoch: epoch, p_expected_rev: expectedRev, p_policy: policy }),
    push: ({ epoch, writerId, writerVersion, batchNo, requestHash, items }) =>
      rpc("push", {
        p_epoch: epoch,
        p_writer_id: writerId,
        p_writer_version: writerVersion,
        p_batch_no: batchNo,
        p_request_hash: requestHash,
        p_items: items,
      }),
    pull: ({ epoch, cursor, maxItems = 500, maxBytes = 4000000 }) =>
      rpc("pull", {
        p_epoch: epoch,
        p_cursor: cursor,
        p_max_items: maxItems,
        p_max_bytes: maxBytes,
      }),
    inventory: ({ epoch, afterId = null, limit = 1000 }) =>
      rpc("inventory", { p_epoch: epoch, p_after_id: afterId, p_limit: limit }),
    attachmentReserve: ({ epoch, hash, size, mime }) =>
      rpc("attachment_reserve", { p_epoch: epoch, p_hash: hash, p_size: size, p_mime: mime }),
    attachmentStored: ({ epoch, hash }) =>
      rpc("attachment_stored", { p_epoch: epoch, p_hash: hash }),
    attachmentInventory: ({ epoch, afterHash = null, limit = 1000 }) =>
      rpc("attachment_inventory", { p_epoch: epoch, p_after_hash: afterHash, p_limit: limit }),
    attachmentGc: ({ epoch, graceSeconds = 604800 }) =>
      rpc("attachment_gc", { p_epoch: epoch, p_grace_seconds: graceSeconds }),
    attachmentForget: ({ epoch, hash }) =>
      rpc("attachment_forget", { p_epoch: epoch, p_hash: hash }),
    attachmentPurgeMoved: ({ epoch }) => rpc("attachment_purge_moved", { p_epoch: epoch }),
    createAttachmentUpload(args) {
      const metadata = { bucketName: bucket, objectName: objectName(args), contentType: args.mime };
      return storage(origin + tusPath, "POST", {
        ...tus,
        "Upload-Length": String(args.size),
        "Upload-Metadata": Object.entries(metadata)
          .map(([key, value]) => key + " " + Buffer.from(value).toString("base64"))
          .join(","),
      });
    },
    headAttachmentUpload: ({ url }) => storage(uploadUrl(url), "HEAD", tus),
    patchAttachmentUpload: ({ url, offset, bytes }) =>
      storage(
        uploadUrl(url),
        "PATCH",
        {
          ...tus,
          "Upload-Offset": String(offset),
          "Content-Type": "application/offset+octet-stream",
        },
        bytes
      ),
    getAttachment: (args) =>
      storage(
        origin + "/storage/v1/object/authenticated/" + bucket + "/" + objectName(args),
        "GET",
        {},
        undefined,
        args.size
      ),
    deleteAttachment: (args) =>
      storage(
        origin + "/storage/v1/object/" + bucket,
        "DELETE",
        { "Content-Type": "application/json" },
        JSON.stringify({ prefixes: [objectName(args)] })
      ),
    putBlobChunks: ({ epoch, hash, size, chunkCount, chunks }) =>
      rpc("put_blob_chunks", {
        p_epoch: epoch,
        p_hash: hash,
        p_size: size,
        p_chunk_count: chunkCount,
        p_chunks: chunks,
      }),
    getBlob: ({ epoch, hash, fromChunk = 0, maxChunks = 4 }) =>
      rpc("get_blob", {
        p_epoch: epoch,
        p_hash: hash,
        p_from_chunk: fromChunk,
        p_max_chunks: maxChunks,
      }),
    moveFreeze: ({ epoch, moveId, target }) =>
      rpc("move_freeze", { p_epoch: epoch, p_move_id: moveId, p_target: target }),
    moveExport: ({ epoch, moveId, afterSeq, limit = 500 }) =>
      rpc("move_export", {
        p_epoch: epoch,
        p_move_id: moveId,
        p_after_seq: afterSeq,
        p_limit: limit,
      }),
    moveReceipts: ({ epoch, moveId }) =>
      rpc("move_receipts", { p_epoch: epoch, p_move_id: moveId }),
    moveBlobs: ({ epoch, moveId, afterHash = null, limit = 500 }) =>
      rpc("move_blobs", {
        p_epoch: epoch,
        p_move_id: moveId,
        p_after_hash: afterHash,
        p_limit: limit,
      }),
    moveDigest: ({ epoch, moveId }) => rpc("move_digest", { p_epoch: epoch, p_move_id: moveId }),
    moveFinish: ({ epoch, moveId, movedTo }) =>
      rpc("move_finish", { p_epoch: epoch, p_move_id: moveId, p_moved_to: movedTo }),
    moveAbort: ({ epoch, moveId }) => rpc("move_abort", { p_epoch: epoch, p_move_id: moveId }),
    movePurge: ({ moveId, confirm }) =>
      rpc("move_purge", { p_move_id: moveId, p_confirm: confirm }),
    moveAdopt: ({ moveId, libraryId, source }) =>
      rpc("move_adopt", { p_move_id: moveId, p_library_id: libraryId, p_source: source }),
    moveImport: ({ moveId, items, changes }) =>
      rpc("move_import", { p_move_id: moveId, p_items: items, p_changes: changes }),
    moveImportReceipts: ({ moveId, receipts }) =>
      rpc("move_import_receipts", { p_move_id: moveId, p_receipts: receipts }),
    movePutBlobChunks: ({ moveId, hash, size, chunkCount, chunks }) =>
      rpc("move_put_blob_chunks", {
        p_move_id: moveId,
        p_hash: hash,
        p_size: size,
        p_chunk_count: chunkCount,
        p_chunks: chunks,
      }),
    moveDigestTarget: ({ moveId }) => rpc("move_digest_target", { p_move_id: moveId }),
    moveCreateInvites: ({ moveId, deviceIds }) =>
      rpc("move_create_invites", { p_move_id: moveId, p_device_ids: deviceIds }),
    moveActivate: ({ moveId, sourceDigest, cutoffSeq, chainHead, epoch, policy, policyRev }) =>
      rpc("move_activate", {
        p_move_id: moveId,
        p_source_digest: sourceDigest,
        p_cutoff_seq: cutoffSeq,
        p_chain_head: chainHead,
        p_epoch: epoch,
        p_policy: policy ?? null,
        p_policy_rev: policyRev ?? null,
      }),
    moveCancel: ({ moveId }) => rpc("move_cancel", { p_move_id: moveId }),
    moveStatus: ({ moveId }) => rpc("move_status", { p_move_id: moveId }),
  };
}

module.exports = { createHttpTransport, projectOrigin };

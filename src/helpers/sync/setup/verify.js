const { projectOrigin } = require("../transport/httpTransport");
const { randomUUID } = require("node:crypto");

function authLock(current) {
  const social = Object.keys(current).filter((key) => /^external_.*_enabled$/.test(key));
  return {
    ...Object.fromEntries(social.map((key) => [key, false])),
    disable_signup: false,
    external_email_enabled: false,
    external_phone_enabled: false,
    external_anonymous_users_enabled: true,
    refresh_token_rotation_enabled: true,
    hook_before_user_created_enabled: true,
    hook_before_user_created_uri: "pg-functions://postgres/samma/before_user_created",
  };
}

function check(value) {
  if (!value)
    throw Object.assign(new Error("verification_failed"), { code: "verification_failed" });
}

async function verifyBackend(options) {
  const actual = await options.api.getAuthConfig(options.ref);
  check(Object.entries(authLock(actual)).every(([key, value]) => actual[key] === value));
  await verifySurface(options);
}

async function verifySurface({ api, ref, url, publishableKey, fetch: request = globalThis.fetch }) {
  projectOrigin(url);
  async function probe(path, body, headers = {}) {
    try {
      const res = await request(url + path, {
        method: body === undefined ? "GET" : "POST",
        redirect: "error",
        signal: AbortSignal.timeout(15000),
        headers: { apikey: publishableKey, "Content-Type": "application/json", ...headers },
        body: JSON.stringify(body),
      });
      return { status: res.status, data: await res.json().catch(() => null) };
    } catch {
      throw Object.assign(new Error("network"), { code: "network" });
    }
  }
  const listing = await probe("/rest/v1/");
  const privateObject =
    /^(?:instance|libraries|devices|items|changes|moves|invites|blobs|blob_?chunks|writer_?receipts|schema_?migrations)(?:collection|connection|edge|filter|insertinput|updateinput|orderBy)?$/i;
  if (listing.status === 200) {
    check(
      listing.data?.paths &&
        Object.keys(listing.data.paths).every(
          (path) =>
            !privateObject.test(path.slice(1)) &&
            !(path.includes("samma") && !path.startsWith("/rpc/samma_"))
        )
    );
  } else check(listing.status === 401);
  const rest = await probe("/rest/v1/instance", undefined, { "Accept-Profile": "samma" });
  check(rest.status === 406 && rest.data?.code === "PGRST106");
  const graphql = await probe("/graphql/v1", { query: "{ __schema { types { name } } }" });
  const types = graphql.data?.data?.__schema?.types;
  if (Array.isArray(types))
    check(!types.some(({ name }) => /samma/i.test(name) || privateObject.test(name)));
  else
    check(
      !(await api.runQuery(ref, "select 1 from pg_extension where extname='pg_graphql'")).length
    );
  const hash = "0".repeat(64);
  const moveId = randomUUID();
  const args = {
    hello: { p_epoch: 1, p_device: {} },
    set_policy: { p_epoch: 1, p_expected_rev: 0, p_policy: {} },
    push: {
      p_epoch: 1,
      p_writer_id: randomUUID(),
      p_writer_version: 1,
      p_batch_no: 1,
      p_request_hash: hash,
      p_items: [],
    },
    pull: { p_epoch: 1, p_cursor: 0 },
    inventory: { p_epoch: 1 },
    put_blob_chunks: { p_epoch: 1, p_hash: hash, p_size: 0, p_chunk_count: 1, p_chunks: [] },
    get_blob: { p_epoch: 1, p_hash: hash },
    create_invite: {},
    devices: {},
    redeem_invite: { p_code: "", p_name: "" },
    remove_device: { p_device_id: randomUUID() },
    move_freeze: { p_epoch: 1, p_move_id: moveId, p_target: {} },
    move_export: { p_epoch: 1, p_move_id: moveId, p_after_seq: 0, p_limit: 1 },
    move_receipts: { p_epoch: 1, p_move_id: moveId },
    move_blobs: { p_epoch: 1, p_move_id: moveId, p_after_hash: null, p_limit: 1 },
    move_digest: { p_epoch: 1, p_move_id: moveId },
    move_finish: { p_epoch: 1, p_move_id: moveId, p_moved_to: {} },
    move_abort: { p_epoch: 1, p_move_id: moveId },
    move_purge: { p_move_id: moveId, p_confirm: false },
    move_adopt: { p_move_id: moveId, p_library_id: randomUUID(), p_source: {} },
    move_import: { p_move_id: moveId, p_items: [], p_changes: [] },
    move_import_receipts: { p_move_id: moveId, p_receipts: [] },
    move_put_blob_chunks: {
      p_move_id: moveId,
      p_hash: hash,
      p_size: 0,
      p_chunk_count: 1,
      p_chunks: [],
    },
    move_digest_target: { p_move_id: moveId },
    move_create_invites: { p_move_id: moveId, p_device_ids: [] },
    move_activate: {
      p_move_id: moveId,
      p_source_digest: hash,
      p_cutoff_seq: 0,
      p_chain_head: "",
      p_epoch: 1,
    },
    move_cancel: { p_move_id: moveId },
    move_status: { p_move_id: moveId },
  };
  for (const [name, body] of Object.entries(args)) {
    const rpc = await probe("/rest/v1/rpc/samma_" + name, body);
    check([401, 403, 404].includes(rpc.status) && ["42501", "PGRST202"].includes(rpc.data?.code));
  }
  const denied = await probe("/auth/v1/signup", {});
  check(denied.status === 403 && JSON.stringify(denied.data).includes("samma:invite_required"));
  check((await api.runQuery(ref, "select samma.samma_self_test() as ok"))[0]?.ok === true);
}

module.exports = { authLock, verifyBackend, verifySurface };

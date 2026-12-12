const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const bucket = "samma-attachments";

// After erase no device can insert or read. Always list page zero again so a
// retry after a partial Storage failure cannot skip the remaining objects.
async function clearAttachments(send, url, headers, libraryId) {
  const prefix = libraryId + "/";
  let previous;
  for (;;) {
    const listing = await send(url + "/storage/v1/object/list/" + bucket, {
      method: "POST",
      redirect: "error",
      headers,
      body: JSON.stringify({
        prefix,
        limit: 100,
        offset: 0,
        sortBy: { column: "name", order: "asc" },
      }),
    });
    if (!listing.ok) return false;
    const rows = await listing.json();
    if (!Array.isArray(rows) || rows.some((row) => !/^[0-9a-f]{64}$/.test(row?.name))) return false;
    if (!rows.length) return true;
    // A 2xx response from remove can still mean no rows were deleted.
    if (rows[0].name === previous) return false;
    previous = rows[0].name;
    const result = await send(url + "/storage/v1/object/" + bucket, {
      method: "DELETE",
      redirect: "error",
      headers,
      body: JSON.stringify({ prefixes: rows.map(({ name }) => prefix + name) }),
    });
    if (!result.ok) return false;
  }
}

export function createHandler({ env, fetch: send = fetch }) {
  return async (request) => {
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const authorization = request.headers.get("authorization");
    if (!/^Bearer \S+$/i.test(authorization || "")) return new Response(null, { status: 401 });
    const body = await request.json().catch(() => null);
    if (
      body?.confirm !== true ||
      (body.delete_account !== undefined && typeof body.delete_account !== "boolean")
    )
      return new Response(null, { status: 400 });
    try {
      const url = env("SUPABASE_URL");
      const erase = await send(url + "/rest/v1/rpc/samma_erase_library", {
        method: "POST",
        redirect: "error",
        headers: {
          authorization,
          apikey: env("SUPABASE_ANON_KEY"),
          "content-type": "application/json",
        },
        body: JSON.stringify({ p_confirm: true }),
      });
      if (!erase.ok) return new Response(null, { status: erase.status });
      const { status, owner_id, library_id } = await erase.json();
      if (status !== "erased" || !uuid.test(owner_id) || !uuid.test(library_id))
        return new Response(null, { status: 502 });
      const key = env("SUPABASE_SERVICE_ROLE_KEY");
      const headers = {
        authorization: "Bearer " + key,
        apikey: key,
        "content-type": "application/json",
      };
      if (!(await clearAttachments(send, url, headers, library_id)))
        return Response.json({ status: "storage_delete_pending" }, { status: 502 });
      if (body.delete_account) {
        const result = await send(url + "/auth/v1/admin/users/" + owner_id, {
          method: "DELETE",
          redirect: "error",
          headers,
        });
        if (!result.ok && result.status !== 404)
          return Response.json({ status: "account_delete_pending" }, { status: 502 });
      }
      return Response.json({ status: "erased" });
    } catch {
      return new Response(null, { status: 502 });
    }
  };
}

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
      const { status, owner_id } = await erase.json();
      if (status !== "erased" || !/^[0-9a-f-]{36}$/i.test(owner_id))
        return new Response(null, { status: 502 });
      if (body.delete_account) {
        const key = env("SUPABASE_SERVICE_ROLE_KEY");
        const result = await send(url + "/auth/v1/admin/users/" + owner_id, {
          method: "DELETE",
          redirect: "error",
          headers: { authorization: "Bearer " + key, apikey: key },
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

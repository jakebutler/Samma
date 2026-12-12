const base = "https://api.supabase.com/v1/oauth/";
const redirect = "http://localhost:47719/supabase/callback";
const response = (status, data = { error: "request_failed" }) =>
  Response.json(data, { status, headers: { "Cache-Control": "no-store" } });

async function readBody(req) {
  const reader = req.body?.getReader();
  if (!reader) return null;
  const chunks = [];
  let length = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    length += value.length;
    if (length > 8192) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return JSON.parse(await new Blob(chunks).text());
}

export function createHandler({ store, clientId, secret, fetchImpl = fetch, now = Date.now }) {
  return async (req) => {
    try {
      const ip = req.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim();
      if (!(await store("limit", ip ? "ip:" + ip : null))) return response(429);
      if (req.method !== "POST") return response(405);
      const action = new URL(req.url).pathname.split("/").pop();
      if (!["start", "exchange", "refresh", "revoke"].includes(action)) return response(404);
      let body;
      try {
        body = await readBody(req);
      } catch {
        return response(400);
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) return response(400);
      if (action === "start") {
        const state = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) =>
          b.toString(16).padStart(2, "0")
        ).join("");
        await store("start", state, now());
        return response(200, { state });
      }
      let params;
      if (action === "exchange") {
        if (
          typeof body.code !== "string" ||
          !body.code ||
          typeof body.state !== "string" ||
          typeof body.code_verifier !== "string" ||
          !/^[A-Za-z0-9._~-]{43,128}$/.test(body.code_verifier)
        )
          return response(400);
        if (!(await store("consume", body.state, now())))
          return response(400, { error: "invalid_state" });
        params = {
          grant_type: "authorization_code",
          code: body.code,
          code_verifier: body.code_verifier,
          redirect_uri: redirect,
        };
      } else {
        if (typeof body.refresh_token !== "string" || !body.refresh_token) return response(400);
        params = { grant_type: "refresh_token", refresh_token: body.refresh_token };
      }
      const revoke = action === "revoke";
      const res = await fetchImpl(base + (revoke ? "revoke" : "token"), {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(15000),
        headers: revoke
          ? { "Content-Type": "application/json" }
          : {
              Authorization: "Basic " + btoa(clientId + ":" + secret),
              "Content-Type": "application/x-www-form-urlencoded",
            },
        body: revoke
          ? JSON.stringify({
              client_id: clientId,
              client_secret: secret,
              refresh_token: body.refresh_token,
            })
          : new URLSearchParams(params),
      });
      if (!res.ok) return response(res.status === 429 ? 429 : res.status >= 500 ? 502 : 400);
      if (revoke) return response(200, { revoked: true });
      const { access_token, refresh_token, expires_in } = await res.json();
      if (!access_token || !refresh_token || !(expires_in > 0)) return response(502);
      return response(200, { access_token, refresh_token, expires_in });
    } catch {
      return response(503);
    }
  };
}

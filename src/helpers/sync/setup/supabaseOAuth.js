function createSupabaseOAuth({
  refreshStore,
  clientId = process.env.SUPABASE_OAUTH_CLIENT_ID,
  functionUrl = process.env.SUPABASE_OAUTH_FUNCTION_URL,
  fetchImpl = fetch,
  loopback = (options) => require("../../oauthLoopbackFlow").runOAuthLoopbackFlow(options),
  now = Date.now,
}) {
  let access, expiry, refreshing;
  async function post(action, body, signal) {
    let res;
    try {
      res = await fetchImpl(functionUrl + "/" + action, {
        method: "POST",
        redirect: "error",
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(20000)])
          : AbortSignal.timeout(20000),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    } catch {
      throw Object.assign(new Error("network"), { code: "network", status: 0 });
    }
    if (!res.ok) {
      const code =
        res.status >= 500 || res.status === 429
          ? "network"
          : action === "refresh"
            ? "refresh_failed"
            : "auth_refused";
      throw Object.assign(new Error(code), { code });
    }
    return res.json();
  }
  function save(tokens) {
    if (!tokens.access_token || !tokens.refresh_token || !(tokens.expires_in > 0))
      throw new Error("auth_refused");
    refreshStore.set(tokens.refresh_token);
    expiry = now() + tokens.expires_in * 1000;
    access = tokens.access_token;
    return access;
  }
  return {
    available: Boolean(clientId && functionUrl && /^https:\/\//.test(functionUrl)),
    async authorize(signal) {
      const { state } = await post("start", {}, signal);
      if (!/^[a-f0-9]{64}$/.test(state)) throw new Error("auth_refused");
      const tokens = await loopback({
        issuedState: state,
        redirectHost: "localhost",
        ports: [47719],
        callbackPath: "/supabase/callback",
        errorParam: "supabase_error",
        timeoutMs: 600000,
        signal,
        buildAuthUrl(redirectUri, state, challenge) {
          const url = new URL("https://api.supabase.com/v1/oauth/authorize");
          url.search = new URLSearchParams({
            client_id: clientId,
            redirect_uri: redirectUri,
            response_type: "code",
            state,
            code_challenge: challenge,
            code_challenge_method: "S256",
          });
          return url.toString();
        },
        handleCallback: (code, _uri, verifier) =>
          post("exchange", { state, code, code_verifier: verifier }),
      });
      save(tokens);
    },
    async getAccessToken() {
      if (access && now() + 30000 < expiry) return access;
      refreshing ||= post("refresh", { refresh_token: refreshStore.get() })
        .then(save)
        .finally(() => {
          refreshing = null;
        });
      return refreshing;
    },
    async revoke() {
      if (refreshing) await refreshing.catch(() => {});
      try {
        await post("revoke", { refresh_token: refreshStore.get() });
      } catch {
        console.warn("Supabase OAuth revocation could not be confirmed.");
      } finally {
        refreshStore.forget();
        access = null;
      }
    },
  };
}
module.exports = { createSupabaseOAuth };

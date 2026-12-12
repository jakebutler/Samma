import { createHandler } from "./handler.mjs";

const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const rpc = Deno.env.get("SUPABASE_URL") + "/rest/v1/rpc/corvo_oauth_store";
// verify_jwt is off. The desktop has no Corvo session. All calls are rate
// limited, and exchanges also require a one-use state and the PKCE verifier.
Deno.serve(
  createHandler({
    clientId: Deno.env.get("CORVO_OAUTH_CLIENT_ID")!,
    secret: Deno.env.get("CORVO_OAUTH_CLIENT_SECRET")!,
    async store(action: string, value: string | null) {
      const res = await fetch(rpc, {
        method: "POST",
        headers: {
          apikey: key,
          Authorization: "Bearer " + key,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ action, value }),
      });
      if (!res.ok) throw new Error("storage unavailable");
      return res.json();
    },
  })
);

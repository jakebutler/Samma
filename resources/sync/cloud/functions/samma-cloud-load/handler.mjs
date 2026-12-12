export function createHandler({ env, fetch: send = fetch }) {
  return async (request) => {
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const secret = env("SAMMA_LOAD_TOKEN");
    if (!secret || request.headers.get("authorization") !== "Bearer " + secret)
      return new Response(null, { status: 403 });
    try {
      const key = env("SUPABASE_SERVICE_ROLE_KEY");
      const response = await send(env("SUPABASE_URL") + "/rest/v1/rpc/samma_cloud_load", {
        method: "POST",
        redirect: "error",
        headers: { apikey: key, authorization: "Bearer " + key },
      });
      if (!response.ok) return new Response(null, { status: 502 });
      const report = await response.json();
      const apiKey = env("RESEND_API_KEY"),
        from = env("CORVO_ALERT_FROM"),
        to = env("CORVO_ALERT_EMAIL");
      if (
        Object.entries(report).some(([k, v]) => k.endsWith("_threshold") && v === true) &&
        apiKey &&
        from &&
        to
      ) {
        const mail = await send("https://api.resend.com/emails", {
          method: "POST",
          redirect: "error",
          headers: { authorization: "Bearer " + apiKey, "content-type": "application/json" },
          body: JSON.stringify({
            from,
            to: [to],
            subject: "Samma Cloud usage reached 70%",
            text: JSON.stringify(report),
          }),
        });
        if (!mail.ok) return new Response(null, { status: 502 });
      }
      return Response.json(report);
    } catch {
      return new Response(null, { status: 502 });
    }
  };
}

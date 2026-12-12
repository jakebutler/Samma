const { projectOrigin } = require("../transport/httpTransport");

function cloudConfig(env = process.env, development = false, local = {}) {
  function read(name) {
    return (
      env[name] ||
      (development ? env["NEXT_PUBLIC_" + name] || local["NEXT_PUBLIC_" + name] : undefined)
    );
  }
  const url = read("SAMMA_CLOUD_SUPABASE_URL")?.replace(/\/$/, "");
  const publishableKey = read("SAMMA_CLOUD_SUPABASE_PUBLISHABLE_KEY");
  if (!/^sb_publishable_[\w-]+$/.test(publishableKey || "")) return null;
  try {
    return { mode: "cloud", url: projectOrigin(url), publishableKey };
  } catch {
    return null;
  }
}

module.exports = { cloudConfig };

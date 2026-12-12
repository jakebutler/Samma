const API = "https://api.supabase.com/v1";

function createManagementApi({ accessToken, fetch: fetchImpl = globalThis.fetch }) {
  if (!accessToken || !fetchImpl) throw new Error("Management API credentials or fetch missing");
  async function request(path, options = {}) {
    for (let attempt = 0; ; attempt++) {
      let response;
      try {
        response = await fetchImpl(`${API}${path}`, {
          ...options,
          headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
        });
      } catch {
        throw Object.assign(new Error("Management API network error"), { status: 0 });
      }
      if (response.status === 429 && attempt < 5) {
        const value = response.headers.get("retry-after");
        const seconds = value && Number(value);
        const date = value && Date.parse(value);
        const delay =
          value && Number.isFinite(seconds)
            ? seconds * 1000
            : value && Number.isFinite(date)
              ? Math.max(0, date - Date.now())
              : 1000 * 2 ** attempt;
        await new Promise((resolve) => setTimeout(resolve, Math.max(0, delay)));
        continue;
      }
      if (!response.ok)
        throw Object.assign(new Error(`Management API request failed (HTTP ${response.status})`), {
          status: response.status,
        });
      return response.status === 204 ? null : response.json();
    }
  }
  const project = (ref) => `/projects/${encodeURIComponent(ref)}`;
  return {
    getProject: (ref) => request(project(ref)),
    runQuery: (ref, sql) =>
      request(`${project(ref)}/database/query`, {
        method: "POST",
        body: JSON.stringify({ query: sql }),
      }),
    getAuthConfig: (ref) => request(`${project(ref)}/config/auth`),
    getApiKeys: async (ref) => {
      const keys = await request(`${project(ref)}/api-keys`);
      return keys
        .filter((key) => key.type === "publishable")
        .map(({ name, type, api_key }) => ({ name, type, api_key }));
    },
  };
}
module.exports = { createManagementApi };

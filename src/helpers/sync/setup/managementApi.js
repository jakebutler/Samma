const API = "https://api.supabase.com/v1";

function createManagementApi({ accessToken, fetch: fetchImpl = globalThis.fetch }) {
  if (!accessToken || !fetchImpl) throw new Error("Management API credentials or fetch missing");
  async function request(path, options = {}) {
    for (let attempt = 0; ; attempt++) {
      let response;
      try {
        response = await fetchImpl(`${API}${path}`, {
          ...options,
          redirect: "error",
          signal: AbortSignal.timeout(30000),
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
      if (response.status === 204) return null;
      try {
        const body = await response.text();
        return body ? JSON.parse(body) : null;
      } catch {
        throw Object.assign(new Error("Management API returned an unreadable response"), {
          status: 502,
        });
      }
    }
  }
  const project = (ref) => `/projects/${encodeURIComponent(ref)}`;
  return {
    listOrganizations: () => request("/organizations"),
    getOrganization: (slug) => request("/organizations/" + encodeURIComponent(slug)),
    listProjects: () => request("/projects"),
    createProject: (options) =>
      request("/projects", { method: "POST", body: JSON.stringify(options) }),
    restoreProject: (ref) => request(project(ref) + "/restore", { method: "POST" }),
    getProject: (ref) => request(project(ref)),
    runQuery: (ref, sql) =>
      request(`${project(ref)}/database/query`, {
        method: "POST",
        body: JSON.stringify({ query: sql }),
      }),
    updateAuthConfig: (ref, config) =>
      request(`${project(ref)}/config/auth`, { method: "PATCH", body: JSON.stringify(config) }),
    getAuthConfig: (ref) => request(`${project(ref)}/config/auth`),
    getApiKeys: async (ref) => {
      const keys = await request(`${project(ref)}/api-keys?reveal=false`);
      return keys
        .filter((key) => key.type === "publishable")
        .map(({ name, type, api_key }) => ({ name, type, api_key }));
    },
  };
}
module.exports = { createManagementApi };

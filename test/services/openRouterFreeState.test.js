const test = require("node:test");
const assert = require("node:assert/strict");

// OpenRouter's /models answer of 2026-12-10, cut to its free entries and two paid ones.
const catalog = require("../fixtures/openRouterFreeCatalog.json");

const store = new Map();
globalThis.localStorage = {
  getItem: (key) => (store.has(key) ? store.get(key) : null),
  setItem: (key, value) => void store.set(key, String(value)),
  removeItem: (key) => void store.delete(key),
};

const load = () => import("../../src/services/ai/openRouterFreeState.ts");

const NOW = Date.UTC(2026, 11, 10, 12);
const MINUTE = 60_000;

const json = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

// A fetch that serves the catalog and one uptime figure per model.
function catalogFetch({ uptime = () => 99, models = catalog, calls = [] } = {}) {
  const fetchImpl = async (input, init) => {
    const url = String(input);
    calls.push({ url, init });
    if (url.endsWith("/models")) return typeof models === "function" ? models() : json(200, models);
    const id = decodeURIComponent(url.split("/models/")[1].replace(/\/endpoints$/, ""));
    const value = uptime(id);
    if (value instanceof Error) throw value;
    return json(200, { data: { endpoints: [{ uptime_last_30m: value, uptime_last_1d: 90 }] } });
  };
  return { fetchImpl, calls };
}

test.beforeEach(() => store.clear());

test("a refresh stores the free models with their uptime, and sends no key", async () => {
  const { refreshFreeRoster, readFreeRoster, getFreeRosterRefreshState } = await load();
  const { fetchImpl, calls } = catalogFetch({
    uptime: (id) => (id === "google/gemma-4-31b-it:free" ? 42.5 : 99),
  });
  const roster = await refreshFreeRoster(fetchImpl);
  assert.equal(roster.models.length, 9);
  assert.deepEqual(readFreeRoster(), roster);
  assert.equal(roster.models.find(({ id }) => id === "google/gemma-4-31b-it:free").uptime, 42.5);
  assert.deepEqual(getFreeRosterRefreshState(), { refreshing: false, error: null });
  assert.equal(calls[0].url, "https://openrouter.ai/api/v1/models");
  assert.ok(
    calls.some(
      ({ url }) =>
        url === "https://openrouter.ai/api/v1/models/google/gemma-4-31b-it%3Afree/endpoints"
    )
  );
  for (const { init } of calls) {
    assert.equal(init.method, "GET");
    assert.equal(init.headers, undefined);
  }
});

test("an uptime figure that can't be read keeps the last one known", async () => {
  const { refreshFreeRoster } = await load();
  await refreshFreeRoster(catalogFetch({ uptime: () => 97 }).fetchImpl);
  const roster = await refreshFreeRoster(
    catalogFetch({
      uptime: (id) => (id === "meta/muse-ember-1.1:free" ? new Error("timeout") : 80),
    }).fetchImpl
  );
  assert.equal(roster.models.find(({ id }) => id === "meta/muse-ember-1.1:free").uptime, 97);
  assert.equal(roster.models.find(({ id }) => id === "liquid/lfm-3-1.7b:free").uptime, 80);
});

test("a failed or empty refresh keeps the list already held", async () => {
  const { refreshFreeRoster, readFreeRoster, getFreeRosterRefreshState } = await load();
  const held = await refreshFreeRoster(catalogFetch().fetchImpl);

  const down = await refreshFreeRoster(catalogFetch({ models: () => json(503, {}) }).fetchImpl);
  assert.deepEqual(down, held);
  assert.deepEqual(readFreeRoster(), held);
  assert.match(getFreeRosterRefreshState().error, /503/);

  const offline = await refreshFreeRoster(async () => {
    throw new TypeError("Failed to fetch");
  });
  assert.deepEqual(offline, held);

  // A catalog of another shape is not "every free model is gone".
  const reshaped = await refreshFreeRoster(catalogFetch({ models: { items: [] } }).fetchImpl);
  assert.deepEqual(reshaped, held);
  assert.equal(getFreeRosterRefreshState().error, "empty");

  await refreshFreeRoster(catalogFetch().fetchImpl);
  assert.equal(getFreeRosterRefreshState().error, null);
});

test("one refresh runs at a time, and listeners hear it start and end", async () => {
  const { refreshFreeRoster, subscribeFreeMode, getFreeModeRevision, getFreeRosterRefreshState } =
    await load();
  let heard = 0;
  const unsubscribe = subscribeFreeMode(() => (heard += 1));
  const before = getFreeModeRevision();
  const { fetchImpl, calls } = catalogFetch();
  const first = refreshFreeRoster(fetchImpl);
  const second = refreshFreeRoster(fetchImpl);
  assert.equal(first, second);
  assert.equal(getFreeRosterRefreshState().refreshing, true);
  await first;
  assert.equal(calls.filter(({ url }) => url.endsWith("/models")).length, 1);
  assert.equal(getFreeRosterRefreshState().refreshing, false);
  assert.ok(heard >= 2);
  assert.ok(getFreeModeRevision() > before);
  unsubscribe();
});

test("a stored list that can't be read counts as no list", async () => {
  const { readFreeRoster, readFreeModeSettings } = await load();
  store.set("openRouterFreeRoster", "{not json");
  assert.equal(readFreeRoster(), null);
  store.set("openRouterFreePrefs", "[]");
  assert.deepEqual(readFreeModeSettings(), {
    excluded: [],
    pinned: "",
    denyDataCollection: false,
    privacyAcknowledged: false,
  });
});

test("the user's list choices are kept, and malformed ones dropped", async () => {
  const { updateFreeModeSettings, readFreeModeSettings } = await load();
  updateFreeModeSettings({ pinned: "a/model:free", excluded: ["b/model:free"] });
  updateFreeModeSettings({ denyDataCollection: true });
  assert.deepEqual(readFreeModeSettings(), {
    excluded: ["b/model:free"],
    pinned: "a/model:free",
    denyDataCollection: true,
    privacyAcknowledged: false,
  });
  store.set("openRouterFreePrefs", JSON.stringify({ excluded: "all", pinned: 7 }));
  const read = readFreeModeSettings();
  assert.deepEqual(read.excluded, []);
  assert.equal(read.pinned, "");
});

test("a cooldown lasts until its time, and a shorter one never shortens it", async () => {
  const { coolDownFreeModels, readFreeHealth, clearFreeModelCooldown } = await load();
  coolDownFreeModels(
    ["a/model:free", "b/model:free"],
    "PROVIDER_UNAVAILABLE",
    NOW + 5 * MINUTE,
    NOW
  );
  coolDownFreeModels(["a/model:free"], "PROVIDER_RATE_LIMITED", NOW + MINUTE, NOW);
  assert.deepEqual(readFreeHealth(NOW), {
    "a/model:free": { until: NOW + 5 * MINUTE, code: "PROVIDER_UNAVAILABLE" },
    "b/model:free": { until: NOW + 5 * MINUTE, code: "PROVIDER_UNAVAILABLE" },
  });
  clearFreeModelCooldown("a/model:free", NOW);
  assert.deepEqual(Object.keys(readFreeHealth(NOW)), ["b/model:free"]);
  assert.deepEqual(readFreeHealth(NOW + 5 * MINUTE), {});
  // Nothing to write for a time already past.
  coolDownFreeModels(["c/model:free"], "PROVIDER_TIMEOUT", NOW - 1, NOW);
  assert.deepEqual(Object.keys(readFreeHealth(NOW)), ["b/model:free"]);
});

test("the account's daily limit lasts until its reset, else until the next UTC midnight", async () => {
  const { recordFreeModeAccountLimit, readFreeModeAccountLimit } = await load();
  const midnight = Date.UTC(2026, 11, 11);
  recordFreeModeAccountLimit({ window: "day", at: NOW });
  assert.deepEqual(readFreeModeAccountLimit(NOW), { window: "day", at: NOW, resetAt: midnight });
  assert.equal(readFreeModeAccountLimit(midnight), null);

  recordFreeModeAccountLimit({ window: "day", at: NOW, resetAt: NOW + 30 * MINUTE });
  assert.equal(readFreeModeAccountLimit(NOW + 29 * MINUTE).resetAt, NOW + 30 * MINUTE);
  assert.equal(readFreeModeAccountLimit(NOW + 30 * MINUTE), null);

  recordFreeModeAccountLimit({ window: "minute", at: NOW });
  assert.equal(readFreeModeAccountLimit(NOW + 59_000).window, "minute");
  assert.equal(readFreeModeAccountLimit(NOW + MINUTE), null);

  recordFreeModeAccountLimit({ window: "day", at: NOW });
  recordFreeModeAccountLimit(null);
  assert.equal(readFreeModeAccountLimit(NOW), null);
});

test("today's free requests are read from the key route", async () => {
  const { fetchFreeModeUsage } = await load();
  const calls = [];
  const answer =
    (body, status = 200) =>
    async (input, init) => {
      calls.push({ url: String(input), init });
      return json(status, body);
    };
  assert.deepEqual(
    await fetchFreeModeUsage(
      " sk-or-test ",
      answer({ data: { free_model_daily_requests: { used: 12, limit: 50, remaining: 38 } } })
    ),
    { used: 12, limit: 50, remaining: 38 }
  );
  assert.equal(calls[0].url, "https://openrouter.ai/api/v1/key");
  assert.equal(calls[0].init.headers.Authorization, "Bearer sk-or-test");
  assert.deepEqual(
    await fetchFreeModeUsage(
      "k",
      answer({ data: { free_model_daily_requests: { used: 3, limit: 1000 } } })
    ),
    { used: 3, limit: 1000, remaining: 997 }
  );
  // Anything else reads as unknown, never as zero.
  assert.equal(await fetchFreeModeUsage("k", answer({ data: {} })), null);
  assert.equal(await fetchFreeModeUsage("k", answer({ error: { code: 401 } }, 401)), null);
  assert.equal(
    await fetchFreeModeUsage("k", async () => {
      throw new TypeError("Failed to fetch");
    }),
    null
  );
  const before = calls.length;
  assert.equal(await fetchFreeModeUsage("  ", answer({})), null);
  assert.equal(calls.length, before);
});

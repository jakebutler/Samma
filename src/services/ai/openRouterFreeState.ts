import { API_ENDPOINTS, buildApiUrl } from "../../config/constants";
import {
  buildFreeRoster,
  DEFAULT_FREE_MODE_PREFS,
  readEndpointUptime,
  type FreeModelHealth,
  type FreeModePrefs,
  type FreeRoster,
} from "../../utils/openRouterFreeModels";

// Free mode's list of models, the user's changes to it, and what the last requests
// learned about each model. All of it lives in localStorage, which the control panel,
// the dictation window and the agent window share, so a model one of them found down is
// skipped by the others.

const ROSTER_KEY = "openRouterFreeRoster";
const PREFS_KEY = "openRouterFreePrefs";
const HEALTH_KEY = "openRouterFreeHealth";
const LAST_ANSWER_KEY = "openRouterFreeLastAnswer";
const ACCOUNT_LIMIT_KEY = "openRouterFreeAccountLimit";

export const FREE_MODE_STORAGE_KEYS = [
  ROSTER_KEY,
  PREFS_KEY,
  HEALTH_KEY,
  LAST_ANSWER_KEY,
  ACCOUNT_LIMIT_KEY,
] as const;

// Free models come and go within a day; a list this old is refreshed before it is trusted.
export const FREE_ROSTER_MAX_AGE_MS = 6 * 60 * 60 * 1000;
// A refresh that failed (offline, OpenRouter down) is not repeated on every request.
const REFRESH_RETRY_MS = 60 * 1000;
// A model that vanished mid-day forces a refresh, at most this often.
const FORCED_REFRESH_MIN_MS = 5 * 60 * 1000;
const CATALOG_TIMEOUT_MS = 20_000;
const UPTIME_TIMEOUT_MS = 8_000;

export interface FreeModeSettings extends FreeModePrefs {
  // Ask OpenRouter to route only to providers that don't keep prompts.
  denyDataCollection: boolean;
  // The privacy notice was read and accepted when Free mode was switched on.
  privacyAcknowledged: boolean;
}

export const DEFAULT_FREE_MODE_SETTINGS: FreeModeSettings = Object.freeze({
  ...DEFAULT_FREE_MODE_PREFS,
  denyDataCollection: false,
  privacyAcknowledged: false,
});

export interface FreeModeAnswer {
  model: string;
  at: number;
  // The model the request started on, when another one answered.
  insteadOf?: string;
}

export interface FreeModeAccountLimit {
  window: "day" | "minute";
  at: number;
  resetAt?: number;
}

const storage = (): Storage | null => {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
};

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = storage()?.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as T) : fallback;
  } catch {
    return fallback;
  }
}

const listeners = new Set<() => void>();
// Bumped on every change so a React subscriber re-reads; the values themselves are
// parsed from storage on demand.
let revision = 0;

function notify() {
  revision += 1;
  for (const listener of listeners) listener();
}

function writeJson(key: string, value: unknown) {
  try {
    storage()?.setItem(key, JSON.stringify(value));
  } catch {
    // A full or blocked store only costs the shared memory, never the request.
  }
  notify();
}

let listeningToStorage = false;

/** Subscribe to Free mode changes made in this window or another one. */
export function subscribeFreeMode(listener: () => void): () => void {
  listeners.add(listener);
  if (!listeningToStorage && typeof window !== "undefined" && window.addEventListener) {
    listeningToStorage = true;
    window.addEventListener("storage", (event) => {
      if (event.key && (FREE_MODE_STORAGE_KEYS as readonly string[]).includes(event.key)) notify();
    });
  }
  return () => {
    listeners.delete(listener);
  };
}

export const getFreeModeRevision = () => revision;

export function readFreeRoster(): FreeRoster | null {
  const roster = readJson<FreeRoster | null>(ROSTER_KEY, null);
  return roster && Array.isArray(roster.models) ? roster : null;
}

export function readFreeModeSettings(): FreeModeSettings {
  const saved = readJson<Partial<FreeModeSettings>>(PREFS_KEY, {});
  return {
    excluded: Array.isArray(saved.excluded)
      ? saved.excluded.filter((id) => typeof id === "string")
      : [],
    pinned: typeof saved.pinned === "string" ? saved.pinned : "",
    denyDataCollection: saved.denyDataCollection === true,
    privacyAcknowledged: saved.privacyAcknowledged === true,
  };
}

export function updateFreeModeSettings(patch: Partial<FreeModeSettings>): FreeModeSettings {
  const next = { ...readFreeModeSettings(), ...patch };
  writeJson(PREFS_KEY, next);
  return next;
}

export function readFreeHealth(now: number = Date.now()): FreeModelHealth {
  const saved = readJson<FreeModelHealth>(HEALTH_KEY, {});
  const live: FreeModelHealth = {};
  for (const [id, entry] of Object.entries(saved)) {
    if (entry && typeof entry.until === "number" && entry.until > now) live[id] = entry;
  }
  return live;
}

/** Skip `models` until `until`; a model already skipped for longer keeps its later time. */
export function coolDownFreeModels(
  models: readonly string[],
  code: string,
  until: number,
  now: number = Date.now()
) {
  if (models.length === 0 || until <= now) return;
  const health = readFreeHealth(now);
  for (const id of models) {
    if ((health[id]?.until ?? 0) < until) health[id] = { until, code };
  }
  writeJson(HEALTH_KEY, health);
}

export function clearFreeModelCooldown(model: string, now: number = Date.now()) {
  const health = readFreeHealth(now);
  if (!(model in health)) return;
  delete health[model];
  writeJson(HEALTH_KEY, health);
}

export const readFreeModeAnswer = () => readJson<FreeModeAnswer | null>(LAST_ANSWER_KEY, null);

export function recordFreeModeAnswer(answer: FreeModeAnswer) {
  writeJson(LAST_ANSWER_KEY, answer);
}

/** The account-wide limit a request last ran into, until it resets. */
export function readFreeModeAccountLimit(now: number = Date.now()): FreeModeAccountLimit | null {
  const limit = readJson<FreeModeAccountLimit | null>(ACCOUNT_LIMIT_KEY, null);
  if (!limit || (limit.window !== "day" && limit.window !== "minute")) return null;
  const until =
    limit.window === "minute"
      ? limit.at + 60_000
      : // OpenRouter counts the day in UTC.
        (limit.resetAt ?? Date.UTC(...utcDay(limit.at)) + 24 * 60 * 60 * 1000);
  return until > now ? { ...limit, resetAt: until } : null;
}

const utcDay = (time: number): [number, number, number] => {
  const date = new Date(time);
  return [date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()];
};

export function recordFreeModeAccountLimit(limit: FreeModeAccountLimit | null) {
  if (!limit && !storage()?.getItem(ACCOUNT_LIMIT_KEY)) return;
  writeJson(ACCOUNT_LIMIT_KEY, limit);
}

export interface FreeModeUsage {
  used: number;
  limit: number;
  remaining: number;
}

/**
 * Today's free-model requests on the key's account, from OpenRouter's key route, or
 * null when it can't be read. The key goes nowhere but that request's header.
 */
export async function fetchFreeModeUsage(
  apiKey: string,
  fetchImpl: typeof fetch = (input, init) => fetch(input, init)
): Promise<FreeModeUsage | null> {
  if (!apiKey.trim()) return null;
  try {
    const response = await fetchImpl(buildApiUrl(API_ENDPOINTS.OPENROUTER_BASE, "/key"), {
      method: "GET",
      headers: { Authorization: `Bearer ${apiKey.trim()}` },
      signal: AbortSignal.timeout(UPTIME_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const payload = await response.json();
    const usage = payload?.data?.free_model_daily_requests;
    const limit = Number(usage?.limit);
    const used = Number(usage?.used);
    if (!Number.isFinite(limit) || !Number.isFinite(used) || limit <= 0) return null;
    const remaining = Number(usage?.remaining);
    return {
      used,
      limit,
      remaining: Number.isFinite(remaining) ? remaining : Math.max(0, limit - used),
    };
  } catch {
    return null;
  }
}

async function fetchJson(fetchImpl: typeof fetch, url: string, timeoutMs: number) {
  // No key is sent: the catalog and its uptime figures are public, and a refresh
  // should not depend on a key that may be missing or refused.
  const response = await fetchImpl(url, { method: "GET", signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`OpenRouter answered ${response.status}`);
  return response.json();
}

let refreshInFlight: Promise<FreeRoster | null> | null = null;
let lastRefreshAttempt = 0;
let lastRefreshError: string | null = null;

export const getFreeRosterRefreshState = () => ({
  refreshing: refreshInFlight !== null,
  error: lastRefreshError,
});

/**
 * Read OpenRouter's catalog again and replace the list. One refresh runs at a time; a
 * failed one keeps the list already held, since an old list still routes requests and
 * no list sends them to OpenRouter's own free router.
 */
export function refreshFreeRoster(
  fetchImpl: typeof fetch = (input, init) => fetch(input, init)
): Promise<FreeRoster | null> {
  if (refreshInFlight) return refreshInFlight;
  lastRefreshAttempt = Date.now();
  const run = (async () => {
    try {
      const catalog = await fetchJson(
        fetchImpl,
        buildApiUrl(API_ENDPOINTS.OPENROUTER_BASE, "/models"),
        CATALOG_TIMEOUT_MS
      );
      const listed = buildFreeRoster(catalog);
      const previous = readFreeRoster();
      const uptimes = await Promise.all(
        listed.models.map(async (model): Promise<[string, number | null]> => {
          try {
            const path = `/models/${model.id.split("/").map(encodeURIComponent).join("/")}/endpoints`;
            const payload = await fetchJson(
              fetchImpl,
              buildApiUrl(API_ENDPOINTS.OPENROUTER_BASE, path),
              UPTIME_TIMEOUT_MS
            );
            return [model.id, readEndpointUptime(payload)];
          } catch {
            // One figure that can't be read keeps the last one known for that model.
            return [model.id, previous?.models.find(({ id }) => id === model.id)?.uptime ?? null];
          }
        })
      );
      const roster = buildFreeRoster(catalog, Object.fromEntries(uptimes));
      // An empty answer is far more likely a changed catalog shape than every free
      // model disappearing at once, so it never replaces a list that has models.
      if (roster.models.length === 0 && previous?.models.length) {
        lastRefreshError = "empty";
        return previous;
      }
      lastRefreshError = null;
      writeJson(ROSTER_KEY, roster);
      return roster;
    } catch (error) {
      lastRefreshError = (error as Error)?.message || "failed";
      return readFreeRoster();
    } finally {
      refreshInFlight = null;
      notify();
    }
  })();
  refreshInFlight = run;
  notify();
  return run;
}

/** Start a refresh when the list is missing or old. Never waits for it. */
export function ensureFreeRosterFresh(now: number = Date.now()) {
  if (refreshInFlight || now - lastRefreshAttempt < REFRESH_RETRY_MS) return;
  if (typeof navigator !== "undefined" && navigator.onLine === false) return;
  const roster = readFreeRoster();
  if (roster && now - roster.fetchedAt < FREE_ROSTER_MAX_AGE_MS) return;
  void refreshFreeRoster();
}

/** Start a refresh because a listed model no longer exists, however fresh the list is. */
export function refreshFreeRosterAfterMissingModel(now: number = Date.now()) {
  if (refreshInFlight || now - lastRefreshAttempt < FORCED_REFRESH_MIN_MS) return;
  void refreshFreeRoster();
}

import type { ModelCapability } from "../config/inferenceScopes";

// OpenRouter's own router over its free models. A scope whose model is this id is on
// Free mode: the app swaps in its ranked list of free models, and the router is the
// last resort when the list is empty or all of it failed.
export const OPENROUTER_FREE_MODEL = "openrouter/free";

// A primary and four fallbacks. OpenRouter's own daily limit counts requests, not
// models, so a longer list only adds failed attempts before the error is shown.
export const FREE_CHAIN_LENGTH = 5;

// How many models one request names in `models`. OpenRouter documents no maximum;
// three is what its own examples stay within.
export const FREE_MODELS_PER_REQUEST = 3;

// A cleanup prompt plus a long dictation fits well inside this; smaller windows are
// leftovers no feature here can use.
const MIN_CONTEXT_LENGTH = 8192;

export interface FreeModel {
  id: string;
  name: string;
  contextLength: number;
  tools: boolean;
  structuredOutputs: boolean;
  image: boolean;
  // The model reasons on every request and can't be told not to, so it answers slowly.
  mandatoryReasoning: boolean;
  // Seconds since the epoch, as the catalog gives it.
  created: number;
  // Billions of parameters when the id, name or description states them.
  sizeB: number | null;
  // Percent of requests answered over the last day, when OpenRouter reports it.
  uptime: number | null;
}

export interface FreeRoster {
  fetchedAt: number;
  models: FreeModel[];
}

export interface FreeModePrefs {
  // Models the user took off the list.
  excluded: readonly string[];
  // The model the user wants tried first, on every chain it qualifies for.
  pinned: string;
}

export const DEFAULT_FREE_MODE_PREFS: FreeModePrefs = Object.freeze({ excluded: [], pinned: "" });

// Until when a model is skipped, and the provider error code that put it there.
export type FreeModelHealth = Record<string, { until: number; code: string }>;

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" ? (value as Record<string, unknown>) : {};

const isZeroPrice = (value: unknown) =>
  value !== undefined && value !== null && value !== "" && Number(value) === 0;

function outputsOnlyText(architecture: Record<string, unknown>): boolean {
  const outputs = architecture.output_modalities;
  if (Array.isArray(outputs)) return outputs.length === 1 && outputs[0] === "text";
  return typeof architecture.modality === "string" && architecture.modality.endsWith("->text");
}

// "31b", "1.7b", "550b-a55b" (the total, not its active share), never the "4" of "a4b".
export function parseModelSizeB(text: string): number | null {
  const match = text.toLowerCase().match(/(?<![a-z\d.])(\d+(?:\.\d+)?)b(?![a-z\d])/);
  return match ? Number(match[1]) : null;
}

// A catalog description states a size the id leaves out as "39.8B total", "30.7B dense"
// or "1.7B-parameter"; the total, never the active share of a mixture of experts.
export function parseDescribedSizeB(description: string): number | null {
  const match =
    description.match(/(\d+(?:\.\d+)?)\s?B\s+total\b/i) ??
    description.match(/(\d+(?:\.\d+)?)\s?B[\s-]+(?:dense|param)/i);
  return match ? Number(match[1]) : null;
}

// Every model that writes an answer takes a length cap. One that lists parameters and
// no cap only returns tool calls (a constrained decoder), so it can't clean up a
// dictation or finish a chat turn.
function writesText(parameters: unknown): boolean {
  if (!Array.isArray(parameters) || parameters.length === 0) return true;
  return parameters.includes("max_tokens") || parameters.includes("max_completion_tokens");
}

/**
 * Whether a /models entry is a free text model the app can route to: a `:free` variant
 * priced at zero that writes text and nothing else. Routers and `~` aliases are left out
 * since each repeats a model already listed, and so is a model past its expiration date.
 */
export function isFreeCatalogModel(entry: unknown, now: number = Date.now()): boolean {
  const model = asRecord(entry);
  const id = typeof model.id === "string" ? model.id : "";
  if (!id.endsWith(":free") || id.startsWith("~") || id.startsWith("openrouter/")) return false;
  const pricing = asRecord(model.pricing);
  if (!isZeroPrice(pricing.prompt) || !isZeroPrice(pricing.completion)) return false;
  // A per-request or per-image fee would bill a "free" model.
  for (const fee of ["request", "image"] as const) {
    if (pricing[fee] !== undefined && !isZeroPrice(pricing[fee])) return false;
  }
  if (!outputsOnlyText(asRecord(model.architecture))) return false;
  if (!writesText(model.supported_parameters)) return false;
  if (!(Number(model.context_length) >= MIN_CONTEXT_LENGTH)) return false;
  if (typeof model.expiration_date === "string" && model.expiration_date) {
    const expires = Date.parse(model.expiration_date);
    if (Number.isFinite(expires) && expires <= now) return false;
  }
  return true;
}

export function toFreeModel(entry: unknown): FreeModel {
  const model = asRecord(entry);
  const id = String(model.id);
  const name = typeof model.name === "string" && model.name ? model.name : id;
  const parameters = Array.isArray(model.supported_parameters) ? model.supported_parameters : [];
  const inputs = asRecord(model.architecture).input_modalities;
  return {
    id,
    // The catalog's names end "(free)", which every row here would repeat.
    name: name.replace(/\s*\(free\)\s*$/i, ""),
    contextLength: Number(model.context_length) || 0,
    tools: parameters.includes("tools"),
    structuredOutputs: parameters.includes("structured_outputs"),
    image: Array.isArray(inputs) && inputs.includes("image"),
    mandatoryReasoning: asRecord(model.reasoning).mandatory === true,
    created: Number(model.created) || 0,
    sizeB:
      parseModelSizeB(id) ??
      parseModelSizeB(name) ??
      parseDescribedSizeB(typeof model.description === "string" ? model.description : ""),
    uptime: null,
  };
}

/**
 * The uptime OpenRouter reports for a model's endpoints, as a percent: the best of its
 * endpoints, since a request is routed to whichever answers. The last 30 minutes when
 * measured, otherwise the last day.
 */
export function readEndpointUptime(payload: unknown): number | null {
  const endpoints = asRecord(asRecord(payload).data).endpoints;
  if (!Array.isArray(endpoints)) return null;
  let best: number | null = null;
  for (const endpoint of endpoints) {
    const record = asRecord(endpoint);
    const value = [record.uptime_last_30m, record.uptime_last_1d].find(
      (uptime) => typeof uptime === "number" && Number.isFinite(uptime)
    ) as number | undefined;
    if (value !== undefined && (best === null || value > best)) best = value;
  }
  return best;
}

/** The free models in a /models payload, with any uptime already measured for them. */
export function buildFreeRoster(
  catalog: unknown,
  uptimeById: Readonly<Record<string, number | null>> = {},
  now: number = Date.now()
): FreeRoster {
  const payload = asRecord(catalog);
  const entries = Array.isArray(payload.data) ? payload.data : [];
  const seen = new Set<string>();
  const models: FreeModel[] = [];
  for (const entry of entries) {
    if (!isFreeCatalogModel(entry, now)) continue;
    const model = toFreeModel(entry);
    if (seen.has(model.id)) continue;
    seen.add(model.id);
    models.push({ ...model, uptime: uptimeById[model.id] ?? null });
  }
  return { fetchedAt: now, models };
}

// What a request needs from a model, read from the request itself, so the choice never
// depends on which feature sent it: tools when it sends any, image input when a message
// carries a picture.
export function requestNeeds(body: unknown): ModelCapability[] {
  const request = asRecord(body);
  const needs: ModelCapability[] = [];
  if (Array.isArray(request.tools) && request.tools.length > 0) needs.push("tools");
  const messages = Array.isArray(request.messages) ? request.messages : [];
  const hasImage = messages.some((message) => {
    const content = asRecord(message).content;
    return (
      Array.isArray(content) &&
      content.some((part) => {
        const type = asRecord(part).type;
        return type === "image_url" || type === "image" || type === "input_image";
      })
    );
  });
  if (hasImage) needs.push("image");
  return needs;
}

/** Whether a request turns reasoning off, which a model that must reason refuses. */
export function requestDisablesReasoning(body: unknown): boolean {
  const reasoning = asRecord(asRecord(body).reasoning);
  return reasoning.enabled === false || reasoning.effort === "none";
}

export const canServe = (model: FreeModel, needs: readonly ModelCapability[]) =>
  (!needs.includes("tools") || model.tools) && (!needs.includes("image") || model.image);

// Small models write fine cleanup but lose the thread of a tool call; a stated size
// above the giants adds latency without adding much. A model that states no size is a
// hosted one of unknown weight, scored as mid-sized.
function quality(sizeB: number | null): number {
  if (sizeB === null) return 0.7;
  if (sizeB < 4) return 0.2;
  if (sizeB < 15) return 0.5;
  if (sizeB < 80) return 0.85;
  return 1;
}

/**
 * A model's rank for requests with `needs`; higher is tried earlier. Live uptime leads,
 * then size, then age. A plain-text request (cleanup, translation, a note) waits on the
 * whole answer, so a model that always reasons first is marked down there; a request
 * with tools marks down the smallest models instead.
 */
export function scoreFreeModel(
  model: FreeModel,
  needs: readonly ModelCapability[],
  newest: number,
  oldest: number
): number {
  // An unmeasured model is neither rewarded nor punished for it.
  const uptime = (model.uptime ?? 95) / 100;
  const age = newest > oldest ? (model.created - oldest) / (newest - oldest) : 1;
  let score = 45 * uptime + 30 * quality(model.sizeB) + 10 * age;
  // Below half, most requests to it fail: last, whatever else it offers.
  if (model.uptime !== null && model.uptime < 50) score -= 60;
  if (needs.includes("tools")) {
    if (model.structuredOutputs) score += 5;
    if (model.sizeB !== null && model.sizeB < 4) score -= 20;
  } else {
    if (model.mandatoryReasoning) score -= 25;
    if (model.sizeB !== null && model.sizeB >= 80) score -= 5;
  }
  return score;
}

/** Every roster model that can serve `needs`, best first, the user's exclusions removed. */
export function rankFreeModels(
  roster: FreeRoster | null,
  needs: readonly ModelCapability[],
  prefs: FreeModePrefs = DEFAULT_FREE_MODE_PREFS
): FreeModel[] {
  const candidates = (roster?.models ?? []).filter(
    (model) => canServe(model, needs) && !prefs.excluded.includes(model.id)
  );
  const created = candidates.map((model) => model.created);
  const newest = Math.max(...created);
  const oldest = Math.min(...created);
  const score = (model: FreeModel) => scoreFreeModel(model, needs, newest, oldest);
  return candidates.sort((a, b) => {
    if (a.id === prefs.pinned) return -1;
    if (b.id === prefs.pinned) return 1;
    return score(b) - score(a) || a.id.localeCompare(b.id);
  });
}

/**
 * The models to try for a request, in order: the best ranked that aren't cooling down.
 * When every one is cooling down, the ones due back soonest, since a model that failed
 * a minute ago is a better bet than no model.
 */
export function freeModelChain(
  roster: FreeRoster | null,
  needs: readonly ModelCapability[],
  prefs: FreeModePrefs = DEFAULT_FREE_MODE_PREFS,
  health: FreeModelHealth = {},
  now: number = Date.now()
): string[] {
  const ranked = rankFreeModels(roster, needs, prefs);
  const coolingUntil = (model: FreeModel) => {
    const until = health[model.id]?.until ?? 0;
    return until > now ? until : 0;
  };
  const healthy = ranked.filter((model) => !coolingUntil(model));
  const chain =
    healthy.length > 0 ? healthy : [...ranked].sort((a, b) => coolingUntil(a) - coolingUntil(b));
  return chain.slice(0, FREE_CHAIN_LENGTH).map((model) => model.id);
}

/** A chain cut into the `models` lists of successive requests. */
export function chainBatches(chain: readonly string[]): string[][] {
  const batches: string[][] = [];
  for (let index = 0; index < chain.length; index += FREE_MODELS_PER_REQUEST) {
    batches.push(chain.slice(index, index + FREE_MODELS_PER_REQUEST));
  }
  return batches;
}

/** Whether Free mode can take a screenshot: some listed model reads images and calls tools. */
export const freeRosterSupportsVision = (
  roster: FreeRoster | null,
  prefs: FreeModePrefs = DEFAULT_FREE_MODE_PREFS
) => rankFreeModels(roster, ["tools", "image"], prefs).length > 0;

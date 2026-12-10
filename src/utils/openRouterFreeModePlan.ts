import type { InferenceScope } from "../config/inferenceScopes";
import type { InferenceMode } from "../types/electron";
import { OPENROUTER_FREE_MODEL } from "./openRouterFreeModels";

// What switching Free mode on and off for a feature writes to its model settings. Pure,
// so the rules are tested without the settings store.

// The features with a Free mode switch of their own. The vision override has none: it
// belongs to the voice assistant and is only ever cleared with it.
export const FREE_MODE_SCOPES = [
  "dictationCleanup",
  "dictationAgent",
  "dictationTranslation",
  "noteFormatting",
  "chatIntelligence",
] as const satisfies readonly InferenceScope[];

export type FreeModeScope = (typeof FREE_MODE_SCOPES)[number];

const VISION_OVERRIDE: InferenceScope = "dictationAgentVision";

export interface ScopeSelection {
  mode: InferenceMode;
  cloudMode: string;
  provider: string;
  model: string;
}

// What each feature was set to before Free mode took it, as stored (an empty field is
// one the feature inherits), so switching off puts back exactly that.
export type FreeModeSnapshot = Partial<Record<InferenceScope, ScopeSelection>>;

export type FreeModePatches = Partial<Record<InferenceScope, Partial<ScopeSelection>>>;

export const FREE_MODE_SELECTION: ScopeSelection = Object.freeze({
  mode: "providers",
  cloudMode: "byok",
  provider: "openrouter",
  model: OPENROUTER_FREE_MODEL,
});

export const isFreeModeSelection = (
  selection: Pick<ScopeSelection, "mode" | "provider" | "model"> | undefined
) =>
  selection?.mode === "providers" &&
  selection.provider === "openrouter" &&
  selection.model === OPENROUTER_FREE_MODEL;

type Selections = Partial<Record<InferenceScope, ScopeSelection>>;

/** The features whose requests run on Free mode, from each one's resolved selection. */
export const scopesOnFreeMode = (resolved: Selections): FreeModeScope[] =>
  FREE_MODE_SCOPES.filter((scope) => isFreeModeSelection(resolved[scope]));

// The override rides with the voice assistant's switch.
const coversVisionOverride = (scopes: readonly FreeModeScope[]) =>
  scopes.includes("dictationAgent");

/**
 * Put `scopes` on Free mode. A feature already there keeps the snapshot it has, so
 * switching on twice never records Free mode as the thing to go back to. With the voice
 * assistant, a vision override naming another model is cleared, or its screenshots would
 * still go to that model.
 */
export function planFreeModeOn(
  raw: Selections,
  snapshot: FreeModeSnapshot,
  scopes: readonly FreeModeScope[]
): { snapshot: FreeModeSnapshot; patches: FreeModePatches } {
  const next: FreeModeSnapshot = { ...snapshot };
  const patches: FreeModePatches = {};
  for (const scope of scopes) {
    const current = raw[scope];
    if (!current || isFreeModeSelection(current)) continue;
    next[scope] = { ...current };
    patches[scope] = { ...FREE_MODE_SELECTION };
  }
  const override = raw[VISION_OVERRIDE];
  if (coversVisionOverride(scopes) && override?.model && override.model !== OPENROUTER_FREE_MODEL) {
    next[VISION_OVERRIDE] = { ...override };
    patches[VISION_OVERRIDE] = { model: "" };
  }
  return { snapshot: next, patches };
}

/**
 * Take `scopes` off Free mode, leaving every other feature and its snapshot alone. A
 * feature the switch moved goes back to what it was; one the user set to Free mode by
 * hand has nothing to go back to, so it keeps OpenRouter and asks for a model. A feature
 * changed by hand since is left as the user set it.
 */
export function planFreeModeOff(
  raw: Selections,
  snapshot: FreeModeSnapshot,
  scopes: readonly FreeModeScope[]
): { snapshot: FreeModeSnapshot; patches: FreeModePatches } {
  const next: FreeModeSnapshot = { ...snapshot };
  const patches: FreeModePatches = {};
  for (const scope of scopes) {
    const before = next[scope];
    delete next[scope];
    if (!isFreeModeSelection(raw[scope])) continue;
    patches[scope] = before && !isFreeModeSelection(before) ? { ...before } : { model: "" };
  }
  if (coversVisionOverride(scopes)) {
    const override = next[VISION_OVERRIDE];
    delete next[VISION_OVERRIDE];
    // Only while it is still cleared: a model picked since is the user's newer choice.
    if (override && !raw[VISION_OVERRIDE]?.model) patches[VISION_OVERRIDE] = { ...override };
  }
  return { snapshot: next, patches };
}

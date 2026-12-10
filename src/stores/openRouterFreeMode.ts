import { INFERENCE_SCOPES, type InferenceScope } from "../config/inferenceScopes";
import type { InferenceMode } from "../types/electron";
import {
  planFreeModeOff,
  planFreeModeOn,
  type FreeModePatches,
  type FreeModeScope,
  type FreeModeSnapshot,
  type ScopeSelection,
} from "../utils/openRouterFreeModePlan";
import { ensureFreeRosterFresh } from "../services/ai/openRouterFreeState";
import {
  selectResolvedLLMConfig,
  setResolvedLLMConfig,
  useSettingsStore,
  type SettingsState,
} from "./settingsStore";

// Each feature's Free mode switch, bound to the settings store: it writes the feature's
// ordinary model settings, so everything that reads them (requests, pickers, policy
// clamps) needs to know nothing about the switch.

const SNAPSHOT_KEY = "openRouterFreeModeSnapshot";

const SCOPES = Object.keys(INFERENCE_SCOPES) as InferenceScope[];

/** Each feature's selection as stored: an empty field is one it inherits. */
export function storedSelections(state: SettingsState): Record<InferenceScope, ScopeSelection> {
  const read = (key: keyof SettingsState | undefined) =>
    key ? ((state[key] as string | undefined) ?? "") : "";
  return Object.fromEntries(
    SCOPES.map((scope) => {
      const keys = INFERENCE_SCOPES[scope].storeKeys;
      return [
        scope,
        {
          mode: state[keys.mode] as InferenceMode,
          cloudMode: read(keys.cloudMode),
          provider: read(keys.provider),
          model: read(keys.model),
        },
      ];
    })
  ) as Record<InferenceScope, ScopeSelection>;
}

/** Each feature's selection as its requests use it, inheritance applied. */
export function resolvedSelections(state: SettingsState): Record<InferenceScope, ScopeSelection> {
  return Object.fromEntries(
    SCOPES.map((scope) => {
      const { mode, cloudMode, provider, model } = selectResolvedLLMConfig(state, scope);
      return [scope, { mode, cloudMode: cloudMode ?? "", provider, model }];
    })
  ) as Record<InferenceScope, ScopeSelection>;
}

function readSnapshot(): FreeModeSnapshot {
  try {
    const parsed = JSON.parse(localStorage.getItem(SNAPSHOT_KEY) || "{}");
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function apply(plan: { snapshot: FreeModeSnapshot; patches: FreeModePatches }) {
  try {
    localStorage.setItem(SNAPSHOT_KEY, JSON.stringify(plan.snapshot));
  } catch {
    // Without the snapshot, switching off leaves each feature asking for a model.
  }
  for (const [scope, patch] of Object.entries(plan.patches)) {
    setResolvedLLMConfig(scope as InferenceScope, patch);
  }
}

export function enableFreeMode(scope: FreeModeScope) {
  apply(planFreeModeOn(storedSelections(useSettingsStore.getState()), readSnapshot(), [scope]));
  ensureFreeRosterFresh();
}

export function disableFreeMode(scope: FreeModeScope) {
  apply(planFreeModeOff(storedSelections(useSettingsStore.getState()), readSnapshot(), [scope]));
}

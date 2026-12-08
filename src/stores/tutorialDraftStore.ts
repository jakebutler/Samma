import { create } from "zustand";
import type { TutorialCode, TutorialDraftSummary } from "../types/electron";

interface DraftListState {
  drafts: TutorialDraftSummary[] | null;
  error: TutorialCode | null;
  scopeVersion: number;
  requestedDraftId: string | null;
  pendingDraftIds: string[];
  refresh: () => Promise<void>;
}
let requestVersion = 0;
export const useTutorialDraftStore = create<DraftListState>((set) => ({
  drafts: null,
  error: null,
  scopeVersion: 0,
  requestedDraftId: null,
  pendingDraftIds: [],
  refresh: async () => {
    const version = ++requestVersion;
    const result = await window.electronAPI.tutorialDraftList().catch(() => null);
    if (version !== requestVersion) return;
    if (result?.success === true) set({ drafts: result.drafts, error: null });
    else set({ error: result?.code ?? "note_save_failed" });
  },
}));

// Notes and the recording pill share the same scoped subscription.
let observers = 0;
let unsubscribe: (() => void) | undefined;
export function observeTutorialDrafts() {
  if (observers++ === 0) unsubscribe = subscribeToDrafts();
  return () => {
    if (--observers === 0) {
      unsubscribe?.();
      unsubscribe = undefined;
    }
  };
}

function subscribeToDrafts() {
  const refresh = () => void useTutorialDraftStore.getState().refresh();
  const offChanged = window.electronAPI.onTutorialDraftsChanged(refresh);
  const clearAndRefresh = () => {
    useTutorialDraftStore.setState((state) => ({
      drafts: null,
      error: null,
      requestedDraftId: null,
      pendingDraftIds: [],
      scopeVersion: state.scopeVersion + 1,
    }));
    refresh();
  };
  const offScope = window.electronAPI.onDatabaseAccountScopeChanged?.(clearAndRefresh);
  const offAuth = window.electronAPI.onAuthTokenStateChanged?.(clearAndRefresh);
  refresh();
  return () => {
    offChanged();
    offScope?.();
    offAuth?.();
    requestVersion++;
    useTutorialDraftStore.setState((state) => ({
      drafts: null,
      error: null,
      pendingDraftIds: [],
      scopeVersion: state.scopeVersion + 1,
    }));
  };
}

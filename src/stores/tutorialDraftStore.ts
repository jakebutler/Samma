import { create } from "zustand";
import type { TutorialCode, TutorialDraftSummary } from "../types/electron";

interface DraftListState {
  drafts: TutorialDraftSummary[] | null;
  error: TutorialCode | null;
  refresh: () => Promise<void>;
}
let requestVersion = 0;
export const useTutorialDraftStore = create<DraftListState>((set) => ({
  drafts: null,
  error: null,
  refresh: async () => {
    const version = ++requestVersion;
    const result = await window.electronAPI.tutorialDraftList().catch(() => null);
    if (version !== requestVersion) return;
    if (result?.success === true) set({ drafts: result.drafts, error: null });
    else set({ error: result?.code ?? "note_save_failed" });
  },
}));

// Bind in the Notes recovery section's mount effect. Scope transitions clear
// the old list synchronously, even when a previous IPC response arrives late.
export function observeTutorialDrafts() {
  const refresh = () => void useTutorialDraftStore.getState().refresh();
  const offChanged = window.electronAPI.onTutorialDraftsChanged(refresh);
  const clearAndRefresh = () => {
    useTutorialDraftStore.setState({ drafts: null, error: null });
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
    useTutorialDraftStore.setState({ drafts: null, error: null });
  };
}

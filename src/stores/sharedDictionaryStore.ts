// Local-only fork: the shared dictionary was a team-workspace feature backed
// by the cloud account. No workspace exists to share into, so this module
// keeps the exported shape its consumers rely on while every shared list is
// permanently empty and never syncs.
import { create } from "zustand";
import type { SharedDictionarySnapshot } from "../types/sharedDictionary";

export type ListKey = "all" | "personal" | "allShared" | "workspace" | `space:${string}` | "hidden";

export type SharedDictionaryStatus = "unavailable" | "ready" | "ssoRequired" | "noAccess";

export const SHARED_DICTIONARY_CAPABILITY_KEY = "sharedDictionaryCapability";

export const SHARED_DICTIONARY_ACCESS_KEY = "sharedDictionaryAccess";

export const SHARED_DICTIONARY_PENDING_ARRIVAL_KEY = "sharedDictionaryPendingArrival";

export interface SharedDictionaryArrival {
  workspaceId: string;
  workspaceName?: string;
}

/** No account or workspace exists to welcome anyone into. */
export function hasWelcomedSharedDictionary(_accountId: string, _workspaceId: string): boolean {
  return true;
}

export function recordSharedDictionaryArrival(_arrival: SharedDictionaryArrival): void {}

export function takeSharedDictionaryArrival(): SharedDictionaryArrival | null {
  return null;
}

interface SharedDictionaryState {
  workspaceId: string | null;
  status: SharedDictionaryStatus;
  snapshot: SharedDictionarySnapshot | null;
  syncing: boolean;
  lastSyncedAt: string | null;
  requestedList: ListKey | null;
  movedPersonal: string[];
  generation: number;
  load: (workspaceId: string | null, generation: number) => Promise<boolean>;
  reload: () => Promise<boolean>;
  handleScopeChange: (workspaceId: string | null) => void;
  resetForAccountChange: () => void;
  setRequestedList: (list: ListKey | null) => void;
  setStatus: (status: SharedDictionaryStatus, workspaceId?: string | null) => void;
  setSyncing: (syncing: boolean) => void;
  markSynced: (generation: number) => void;
}

export const useSharedDictionaryStore = create<SharedDictionaryState>((set) => ({
  workspaceId: null,
  status: "unavailable",
  snapshot: null,
  syncing: false,
  lastSyncedAt: null,
  requestedList: null,
  movedPersonal: [],
  generation: 0,

  load: async () => false,
  reload: async () => false,
  handleScopeChange: () => {},
  resetForAccountChange: () => {},
  setRequestedList: (list) => set({ requestedList: list }),
  setStatus: (status) => set({ status }),
  setSyncing: (syncing) => set({ syncing }),
  markSynced: () => {},
}));

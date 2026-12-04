// Local-only fork: workspaces were a cloud-account concept (a container for
// shared team spaces). Every note now lives in the personal scope, which the
// original store represented as activeWorkspaceId === null. This module keeps
// the exported shape its consumers rely on, permanently in that state.
import { create } from "zustand";
import type { Workspace, WorkspaceMember } from "../types/electron";

interface WorkspaceState {
  workspaces: Workspace[];
  loaded: boolean;
  loading: boolean;
  error: boolean;
  /** null is the personal scope — the only scope a local-only account has. */
  activeWorkspaceId: string | null;
  activeWorkspaceProvisional: boolean;
  defaultWorkspaceId: string | null;
  listAccountId: string | null;
  members: WorkspaceMember[];
  membersWorkspaceId: string | null;

  setActiveWorkspaceId: (id: string | null) => void;
  forgetWorkspace: (id: string) => void;
  resetForAccountChange: () => void;
  refresh: (options?: { fresh?: boolean }) => Promise<void>;
  createWorkspace: (name: string) => Promise<Workspace>;
  refreshMembers: (workspaceId: string) => Promise<void>;
}

export const ACTIVE_WORKSPACE_KEY = "activeWorkspaceId";

/** Every window reads null: there is no workspace choice to share. */
export function readActiveWorkspaceId(): string | null {
  return null;
}

export function adoptActiveWorkspaceChoice(_workspaceId: string): void {
  // No workspaces exist to open something of; a personal-scope device never switches.
}

export interface ActiveWorkspaceYield {
  activeWorkspaceId: string | null;
  workspaces: Workspace[];
  defaultWorkspaceId: string | null;
}

export interface PublishedWorkspaceScope {
  activeWorkspaceId: string | null;
  defaultWorkspaceId: string | null;
  accountId: string | null;
}

export function setActiveWorkspaceYieldGuard(
  _guard: ((next: ActiveWorkspaceYield) => boolean) | null
): void {
  // The yield guard arbitrated provisional workspace picks against a late
  // default; with no workspaces there is never a switch to arbitrate.
}

/** No scope handoff to observe: the personal scope is published once, up front. */
export function onWorkspaceScopePublished(
  _listener: (scope: PublishedWorkspaceScope) => void
): () => void {
  return () => {};
}

export const useWorkspaceStore = create<WorkspaceState>(() => ({
  workspaces: [],
  loaded: true,
  loading: false,
  error: false,
  activeWorkspaceId: null,
  activeWorkspaceProvisional: false,
  defaultWorkspaceId: null,
  listAccountId: null,
  members: [],
  membersWorkspaceId: null,

  setActiveWorkspaceId: () => {},
  forgetWorkspace: () => {},
  resetForAccountChange: () => {},
  refresh: async () => {},
  createWorkspace: async () => {
    throw new Error("Workspaces do not exist in the local-only build.");
  },
  refreshMembers: async () => {},
}));

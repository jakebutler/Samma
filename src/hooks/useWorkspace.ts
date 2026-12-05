import { useMemo } from "react";
import type { SpaceItem, Workspace, WorkspaceRole } from "../types/electron";

interface UseWorkspaceResult {
  workspaces: Workspace[];
  active: Workspace | null;
  role: WorkspaceRole | null;
  loaded: boolean;
  /** The account's default workspace, where its existing private notes live. */
  defaultWorkspaceId: string | null;
  setActive: (id: string | null) => void;
  refresh: () => Promise<void>;
}

/**
 * Workspaces are gone in the Gransper hard fork. Every consumer keeps its shape:
 * an empty list, no active workspace, and nothing to refresh.
 */
export function useWorkspace(): UseWorkspaceResult {
  const workspaces = useMemo<Workspace[]>(() => [], []);
  const setActive = useMemo(
    () =>
      (_id: string | null): void => {},
    []
  );
  const refresh = useMemo(() => async (): Promise<void> => {}, []);
  return {
    workspaces,
    active: null,
    role: null,
    loaded: true,
    defaultWorkspaceId: null,
    setActive,
    refresh,
  };
}

export function useSpacesInWorkspaceScope(spaces: SpaceItem[]): SpaceItem[] {
  // No workspaces exist, so the scope filter is the identity.
  return useMemo(() => spaces, [spaces]);
}

export function useEnsureDefaultWorkspace(): void {}

export function useRetryDefaultWorkspace(): { retry: () => void; retrying: boolean } {
  return { retry: () => {}, retrying: false };
}

// Local-only fork: shared-dictionary actions talked to the cloud API. With the
// account surface gone there is nothing to share into or sync from, so every
// action refuses with "planRequired" — the reason the UI already renders as a
// locked state — and the types stay for the views that display them.
export type ShareTarget = string | null;

export type SharedDictionaryActionReason =
  | "alreadyInList"
  | "personalChanged"
  | "planRequired"
  | "ssoRequired"
  | "notMember"
  | "listFull"
  | "invalid"
  | "recentlyDeleted"
  | "network";

export class SharedDictionaryActionError extends Error {
  reason: SharedDictionaryActionReason;
  conflicts: Array<{ id: string; word: string }>;
  appliedCount = 0;
  undo?: () => Promise<void>;
  constructor(
    reason: SharedDictionaryActionReason,
    message: string,
    conflicts: Array<{ id: string; word: string }> = []
  ) {
    super(message);
    this.name = "SharedDictionaryActionError";
    this.reason = reason;
    this.conflicts = conflicts;
  }
}

export interface ActionFailure {
  words: string[];
  reason: SharedDictionaryActionReason;
  target?: ShareTarget;
}

export function toSharedDictionaryActionError(error: unknown): SharedDictionaryActionError {
  if (error instanceof SharedDictionaryActionError) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new SharedDictionaryActionError("planRequired", message);
}

/**
 * Shared actions exist only for the UI paths a locked state can still reach;
 * the throw marks any path that reaches a real shared write.
 */
function throwSharedUnavailable(): never {
  throw new SharedDictionaryActionError("planRequired", "Shared dictionaries are local-only.");
}

/** No shared list exists to add to. */
export async function addSharedWords(
  _workspaceId: string | null,
  _target: ShareTarget,
  _words: string[]
): Promise<{
  added: string[];
  alreadyPresent: string[];
  rejected: string[];
  failed: ActionFailure | null;
}> {
  void throwSharedUnavailable();
  return { added: [], alreadyPresent: [], rejected: [], failed: null };
}

export async function editSharedWord(
  _workspaceId: string | null,
  _entryId: string,
  _word: string
): Promise<void> {
  throwSharedUnavailable();
}

export async function deleteSharedWords(
  _workspaceId: string | null,
  _entryIds: string[]
): Promise<{ undo: () => Promise<void> }> {
  void throwSharedUnavailable();
  return { undo: async () => {} };
}

export async function setSharedWordsHidden(
  _workspaceId: string | null,
  _entryIds: string[],
  _hidden: boolean
): Promise<void> {
  throwSharedUnavailable();
}

export async function sharePersonalWords(
  _workspaceId: string | null,
  _targets: ShareTarget[],
  _words: string[]
): Promise<{
  moved: string[];
  alreadyPresent: Array<{ target: ShareTarget; word: string }>;
  rejected: string[];
  failed: ActionFailure | null;
}> {
  void throwSharedUnavailable();
  return { moved: [], alreadyPresent: [], rejected: [], failed: null };
}

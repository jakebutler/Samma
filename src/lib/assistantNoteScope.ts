/**
 * The spaces whose notes one assistant turn may read: search, its context and every note tool.
 * Workspaces are gone in the Gransper hard fork, so the scope is main's Private alone — the
 * same fallback the multi-workspace version used when nothing said which workspace was active.
 */
export interface AssistantNoteScope {
  spaceIds: number[];
  privateWorkspaceId: string | null;
  privateCreationAllowed: boolean;
}

export async function resolveAssistantNoteScope(): Promise<AssistantNoteScope> {
  const api = typeof window !== "undefined" ? window.electronAPI : undefined;
  try {
    const privateRead = await api?.getPrivateSpaceId?.();
    const privateSpaceId = privateRead ?? null;
    return {
      spaceIds: privateSpaceId != null ? [privateSpaceId] : [],
      privateWorkspaceId: null,
      privateCreationAllowed: false,
    };
  } catch {
    return { spaceIds: [], privateWorkspaceId: null, privateCreationAllowed: false };
  }
}

export async function resolveAssistantScopeSpaceIds(): Promise<number[]> {
  return (await resolveAssistantNoteScope()).spaceIds;
}

/**
 * Whether a chat list shows this chat while the assistant's scope is `scopeSpaceIds` (from
 * resolveAssistantScopeSpaceIds). A chat about a note outside the active workspace stays out, as
 * that note stays out of the chat's grounding: opened, its earlier replies would reach the model as
 * history. Root chats, and chats whose note is gone (`note_space_id` null), always show. Every
 * chat list goes through this: the Chat list, command search's conversations and the agent
 * window's chat switcher.
 */
export function isConversationInScope(
  conversation: { note_space_id?: number | null },
  scopeSpaceIds: readonly number[]
): boolean {
  return conversation.note_space_id == null || scopeSpaceIds.includes(conversation.note_space_id);
}

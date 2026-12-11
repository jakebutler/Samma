import { cloudPost, cloudPostForAuthGeneration } from "./cloudApi.js";

export interface CloudNote {
  revision?: number;
  content_state?: "set" | "clear" | null;
  enhanced_content_state?: "set" | "clear" | null;
  write_applied?: boolean;
  row_created?: boolean;
  id: string;
  client_note_id: string | null;
  title: string | null;
  content: string;
  enhanced_content: string | null;
  note_type: string;
  enhancement_prompt: string | null;
  // Absent from APIs that predate note templates.
  enhancement_template_id?: string | null;
  source_file: string | null;
  audio_duration_seconds: number | null;
  folder_id: string | null;
  transcript: string | null;
  enhanced_at_content_hash: string | null;
  participants: string | null;
  calendar_event_id: string | null;
  diarization_enabled: number | null;
  expected_speaker_count: number | null;
  private_workspace_id?: string | null;
  workspace_id: string | null;
  space_id: string | null;
  // The note's owner (creator), not its last editor. Absent on access_removed
  // stubs and on API versions that predate ownership.
  user_id?: string | null;
  // Creator attribution is separate from the operational custodian. It is
  // explicitly null after the creator deletes their account.
  created_by_user_id?: string | null;
  updated_by_user_id: string | null;
  previous_space_id?: string | null;
  // Redacted stub for a row that moved out of one of the caller's spaces —
  // only id/client_note_id/scope/updated_at are present.
  access_removed?: boolean;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
}

interface SearchResult extends CloudNote {
  score: number;
}

export interface NoteSearchScope {
  spaceIds: string[];
  privateWorkspaceId: string | null;
}

async function search(
  query: string,
  limit?: number,
  scope?: "all",
  spaceId?: string,
  authGeneration?: number,
  noteScope?: NoteSearchScope
): Promise<{ notes: SearchResult[] }> {
  const body = {
    query,
    ...(limit !== undefined ? { limit } : {}),
    ...(scope !== undefined ? { scope } : {}),
    ...(spaceId !== undefined ? { space_id: spaceId } : {}),
    ...(noteScope !== undefined
      ? { space_ids: noteScope.spaceIds, private_workspace_id: noteScope.privateWorkspaceId }
      : {}),
  };
  return authGeneration === undefined
    ? cloudPost<{ notes: SearchResult[] }>("/api/notes/search", body)
    : cloudPostForAuthGeneration<{ notes: SearchResult[] }>(
        "/api/notes/search",
        body,
        authGeneration
      );
}

export { search };
export const NotesService = { search };

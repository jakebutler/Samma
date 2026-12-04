import type { ToolDefinition, ToolExecutionContext, ToolResult } from "./ToolRegistry";
import { resolveFolderId, resolveSpace } from "./utils";
import { syncService } from "../SyncService.js";
import i18n from "../../i18n";
import { captureNoteWriteGuard, type NoteScope } from "./noteScope";

// "Personal" (the name older builds gave it), "Private" or the UI language's name for it.
function namesPrivate(spaceName: string): boolean {
  const name = spaceName.trim().toLowerCase();
  return (
    name === "personal" ||
    name === "private" ||
    name === i18n.t("meetingNotification.folders.private").toLowerCase()
  );
}

/**
 * The Private space the turn's scope can read. Workspaces are gone in the Gransper hard fork;
 * the scope is main's Private alone.
 */
async function activePrivateSpaceId(scopeSpaceIds: ReadonlySet<number>): Promise<number | null> {
  const privateId = (await window.electronAPI.getPrivateSpaceId?.()) ?? null;
  return privateId != null && scopeSpaceIds.has(privateId) ? privateId : null;
}

/**
 * create_note, filing only where the turn's other note tools can read: the teamspaces in `scope`
 * (never another workspace's, where the note would sync) and the active workspace's Private.
 */
export function createCreateNoteTool(scope: NoteScope): ToolDefinition {
  const scopeSpaceIds = new Set(scope.spaceIds);
  return {
    name: "create_note",
    description:
      "Always call list_folders first. Reuse an existing folder whenever one is a reasonable semantic fit for the note's topic (e.g. a story goes into an existing 'Stories' folder), even if the user didn't name it. Only pass a new folder name when nothing existing fits. Creates a note with title, content, optional folder (auto-created if missing), and optional space. When space is omitted, the note AND its folder always stay in the user's private space — folder names never match team folders. Omit space for Private. Explicit names refer to scoped teamspaces (visible to their members), including teamspaces named Private or Personal; an unmatched Private alias uses Private.",
    parameters: {
      type: "object",
      properties: {
        title: {
          type: "string",
          description: "The title of the note",
        },
        content: {
          type: "string",
          description: "The content of the note",
        },
        folder: {
          type: "string",
          description:
            'Folder for the note, resolved within the target space: a plain folder name, or the "Parent / Child" label list_folders shows for a subfolder. Created automatically if it does not exist; a new subfolder needs an existing parent.',
        },
        space: {
          type: "string",
          description:
            "Omit for Private. Explicit names select scoped teamspaces, even those named Private or Personal.",
        },
      },
      required: ["title", "content"],
      additionalProperties: false,
    },
    readOnly: false,

    async execute(
      args: Record<string, unknown>,
      context?: ToolExecutionContext
    ): Promise<ToolResult> {
      const title = args.title as string;
      const content = args.content as string;
      const folderName = args.folder as string | undefined;
      const spaceName = args.space as string | undefined;

      try {
        const writeGuard = await captureNoteWriteGuard(scope);
        if (context?.signal.aborted) return { success: false, data: null, displayText: "" };
        let spaceId: number | null = null;
        if (spaceName?.trim()) {
          const spaces = (await window.electronAPI.getSpaces?.()) ?? [];
          const teamspaces = spaces.filter(
            (space) => space.kind === "team" && scopeSpaceIds.has(space.id)
          );
          const resolved = resolveSpace(teamspaces, spaceName);
          if (!resolved.error) spaceId = resolved.space.id;
          else if (!namesPrivate(spaceName)) {
            return { success: false, data: null, displayText: resolved.error };
          }
        }
        if (spaceId == null) {
          // No space argument, or an unmatched Private alias, means the active workspace's
          // Private: folder resolution must never match a team folder, or the note
          // would silently inherit the team audience (D2 derives space from folder).
          spaceId = await activePrivateSpaceId(scopeSpaceIds);
          if (spaceId == null)
            return {
              success: false,
              data: null,
              displayText: "The turn’s private note scope is unavailable",
            };
        }

        let folderId: number | null = null;
        let folderCreated = false;

        if (folderName) {
          const resolved = await resolveFolderId(
            folderName,
            { createIfMissing: true, writeGuard, signal: context?.signal },
            spaceId
          );
          if (resolved.error) {
            return { success: false, data: null, displayText: resolved.error };
          }
          folderId = resolved.folderId;
          folderCreated = resolved.created;
        }

        if (context?.signal.aborted) return { success: false, data: null, displayText: "" };
        const noteArgs: Parameters<typeof window.electronAPI.saveNote> = [
          title,
          content,
          "personal",
          null,
          null,
          folderId,
          spaceId,
        ];
        if (writeGuard) {
          noteArgs[7] = null;
          noteArgs[8] = writeGuard;
        }
        const result = await window.electronAPI.saveNote(...noteArgs);

        if (!result.success || !result.note) {
          return { success: false, data: null, displayText: "Failed to create note" };
        }

        await scope.protectNotes?.([result.note]);
        syncService.debouncedPush("note", result.note.id);

        const suffix = folderCreated ? ` in new folder "${folderName}"` : "";
        return {
          success: true,
          data: { id: result.note.id, title: result.note.title, folder_id: folderId },
          displayText: `Created note: "${title}"${suffix}`,
        };
      } catch (error) {
        return {
          success: false,
          data: null,
          displayText: `Failed to create note: ${(error as Error).message}`,
        };
      }
    },
  };
}

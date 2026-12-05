// Local-only fork: creating a teamspace required the cloud workspace API. No
// workspace exists to create one in, so the dialog renders nothing.
export default function CreateSpaceDialog(_props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialWorkspaceId?: string | null;
  revealOnCreate?: boolean;
  initialTeam?: unknown;
}): null {
  return null;
}

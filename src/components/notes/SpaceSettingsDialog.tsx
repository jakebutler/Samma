// Local-only fork: a teamspace's settings (members, default/open flags,
// delete) all lived on the cloud API. Team spaces cannot exist without an
// account, so the dialog renders nothing.
export default function SpaceSettingsDialog(_props: {
  space: unknown;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialTab?: string;
  onCloseAutoFocus?: (event: Event) => void;
}): null {
  return null;
}

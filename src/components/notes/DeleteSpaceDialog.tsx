// Local-only fork: deleting a teamspace was a cloud API call. Team spaces
// cannot exist without an account, so there is never a space to delete and
// the dialog renders nothing.
export default function DeleteSpaceDialog(_props: {
  space: unknown;
  onClose: () => void;
  onDeleted?: () => void;
}): null {
  return null;
}

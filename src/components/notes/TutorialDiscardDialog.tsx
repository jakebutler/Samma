import { useTranslation } from "react-i18next";
import { ConfirmDialog } from "../ui/dialog";

// Mount for a specific selected row/session. The destructive callback is only
// reachable from explicit confirmation. Escape and Keep recording dismiss.
export function TutorialDiscardDialog({
  id,
  unsaved = false,
  noteSaved = false,
  onClose,
  onDiscard,
}: {
  id: string;
  unsaved?: boolean;
  noteSaved?: boolean;
  onClose: () => void;
  onDiscard: (id: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={t(unsaved ? "notes.tutorialPill.confirmAbandon" : "notes.tutorialPill.confirmDiscard")}
      description={
        unsaved
          ? undefined
          : t(noteSaved ? "notes.tutorialPill.discardKeepNote" : "notes.tutorialPill.discardMedia")
      }
      confirmText={t("notes.tutorialPill.discard")}
      cancelText={t("notes.tutorialPill.keep")}
      variant="destructive"
      onConfirm={() => onDiscard(id)}
    />
  );
}

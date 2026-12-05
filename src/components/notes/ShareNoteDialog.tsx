// Local-only fork: the share dialog was the cloud-sharing surface. Sharing is
// gone, but the same dialog still hosts the note's local export menu (md/txt/
// srt/json), so it survives as the Export dialog under the same import path.
import { FileText } from "../icons";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../ui/dialog";
import { useTranslation } from "react-i18next";

export interface NoteExportOption {
  id: string;
  label: string;
  onSelect: () => void;
}

interface ShareNoteDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Unused without sharing; kept so callers don't branch. */
  note?: unknown;
  /** Local export formats offered in the dialog body. */
  exportOptions?: NoteExportOption[];
  /** Meaningless without share links; accepted for call-site compatibility. */
  copyLinkOnOpen?: boolean;
}

export default function ShareNoteDialog({
  open,
  onOpenChange,
  exportOptions = [],
}: ShareNoteDialogProps) {
  const { t } = useTranslation();

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-sm">
        <DialogTitle>{t("noteEditor.share.dialog.export")}</DialogTitle>
        <DialogDescription className="sr-only">
          {t("noteEditor.share.dialog.export")}
        </DialogDescription>
        {exportOptions.length > 0 && (
          <div className="mt-1">
            <div className="mt-2 grid grid-cols-2 gap-2">
              {exportOptions.map((option) => (
                <button
                  key={option.id}
                  type="button"
                  onClick={() => {
                    option.onSelect();
                    onOpenChange(false);
                  }}
                  className="flex items-center gap-2.5 rounded-xl border border-border/70 px-3 py-2.5 text-start text-xs font-medium text-foreground/80 transition-colors hover:bg-surface-3 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring/30 dark:border-white/10 dark:hover:bg-surface-2"
                >
                  <FileText size={14} className="shrink-0 text-foreground/55" />
                  {option.label}
                </button>
              ))}
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

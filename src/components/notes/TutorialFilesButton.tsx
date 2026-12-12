import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { FolderOpen } from "../icons";

export function TutorialFilesButton({ noteId, className }: { noteId: number; className: string }) {
  const { t } = useTranslation();
  const [available, setAvailable] = useState<number | null>(null);
  const [failed, setFailed] = useState<number | null>(null);
  useEffect(() => {
    let version = 0;
    const refresh = async () => {
      const current = ++version;
      const result = await window.electronAPI.tutorialCanRevealExport({ noteId }).catch(() => null);
      if (current === version) setAvailable(result?.success && result.canReveal ? noteId : null);
    };
    const scope = window.electronAPI.onDatabaseAccountScopeChanged?.(() => {
      setAvailable(null);
      setFailed(null);
      void refresh();
    });
    const changed = window.electronAPI.onTutorialDraftsChanged?.(refresh);
    void refresh();
    return () => {
      version++;
      scope?.();
      changed?.();
    };
  }, [noteId]);
  if (available !== noteId) return null;
  return (
    <>
      <button
        type="button"
        className={className}
        title={t("notes.tutorialFiles.description")}
        onClick={async () => {
          const result = await window.electronAPI
            .tutorialRevealExport({ noteId })
            .catch(() => null);
          setFailed(result?.success ? null : noteId);
        }}
      >
        <FolderOpen size={14} aria-hidden="true" />
        {t("notes.tutorialFiles.show")}
      </button>
      {failed === noteId && <span role="status">{t("notes.tutorialFiles.revealFailed")}</span>}
    </>
  );
}

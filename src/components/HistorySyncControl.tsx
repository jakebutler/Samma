import React, { useState } from "react";
import { useTranslation } from "react-i18next";
import { useSyncStatus } from "../stores/syncStore";
import { MoreHorizontal } from "./icons";
import { Button } from "./ui/button";
import { Toggle } from "./ui/toggle";
import { SettingsRow } from "./ui/SettingsSection";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "./ui/dialog";

export default function HistorySyncControl({ menu = false }: { menu?: boolean }) {
  const { t } = useTranslation();
  const status = useSyncStatus();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [question, setQuestion] = useState<{ deviceId: string; policyRev: number } | null>(null);
  const library = status?.library;
  if (!library || (menu && status.reason === "suspended")) return null;
  const enabled = library.dictationHistory !== false;
  const disabled = busy || status.reason === "suspended";
  const api = window.electronAPI;
  async function change(purge = false) {
    setBusy(true);
    setError("");
    try {
      if (purge && question) {
        await api.syncPurgeHistory!(question);
        setQuestion(null);
      } else {
        const result = await api.syncSetPolicy!({ dictation_history: !enabled });
        const updated = result.library;
        if (enabled && updated && !updated.dictationHistory && updated.policyRev != null)
          setQuestion({ deviceId: updated.deviceId, policyRev: updated.policyRev });
      }
    } catch (err) {
      setError(
        String(err).includes("upgrade_needed")
          ? t("sync.reason.upgrade_needed")
          : String(err).includes("conflict")
            ? t("sync.history.changed")
            : t("sync.error")
      );
    } finally {
      setBusy(false);
    }
  }
  const asking =
    question &&
    question.deviceId === library.deviceId &&
    question.policyRev === library.policyRev &&
    !enabled;
  return (
    <>
      {menu ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              size="icon"
              variant="ghost"
              aria-label={t("sync.history.menu")}
              disabled={disabled}
            >
              <MoreHorizontal size={16} />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={() => void change()}>
              {enabled ? t("sync.history.stop") : t("sync.history.start")}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : (
        <SettingsRow label={t("sync.history.label")} description={t("sync.history.scope")}>
          <Toggle
            checked={enabled}
            disabled={disabled}
            ariaLabel={t("sync.history.label")}
            onChange={() => void change()}
          />
        </SettingsRow>
      )}
      {asking ? (
        <Dialog open onOpenChange={() => setQuestion(null)}>
          <DialogContent role="alertdialog" hideCloseButton>
            <DialogTitle>{t("sync.history.question")}</DialogTitle>
            <DialogDescription>{t("sync.history.local")}</DialogDescription>
            {error && <p role="alert">{error}</p>}
            <DialogFooter>
              <Button variant="outline" disabled={busy} onClick={() => setQuestion(null)}>
                {t("sync.history.keep")}
              </Button>
              <Button variant="destructive" disabled={busy} onClick={() => void change(true)}>
                {t("sync.history.delete")}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : error ? (
        <p role="alert">{error}</p>
      ) : null}
    </>
  );
}

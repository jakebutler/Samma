import React, { useState } from "react";
import { useTranslation } from "react-i18next";
import type { SyncRegion, SyncStatus } from "../../types/electron";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SettingsGroup } from "../ui/SettingsSection";

export function SyncMoveError({ message }: { message: string }) {
  const { t } = useTranslation();
  const code = message.match(
    /\b(move_in_progress|move_target_not_empty|move_digest_mismatch|move_conflict|move_not_owner|move_repair_needed|move_unreachable)\b/
  )?.[1];
  return <p role="alert">{t(code ? "sync.move." + code : "sync.error")}</p>;
}

interface Props {
  status: SyncStatus;
  busy: boolean;
  run: (action: () => unknown) => Promise<void>;
  onOpenTokens?: () => Promise<void>;
  onRepair?: () => void;
  onCancel?: () => void;
  children?: React.ReactNode;
}

export function SyncMoveSection({
  status,
  busy,
  run,
  onOpenTokens,
  onRepair,
  onCancel,
  children,
}: Props) {
  const { t } = useTranslation();
  const api = window.electronAPI;
  const { move } = status;
  const [choosing, setChoosing] = useState(false);
  const [region, setRegion] = useState<SyncRegion>("americas");
  const [typed, setTyped] = useState<string | null>(null);
  function button(label: string, action: () => unknown, disabled = false) {
    return (
      <Button
        variant="outline"
        size="sm"
        disabled={busy || disabled}
        onClick={() => void run(action)}
      >
        {label}
      </Button>
    );
  }
  if (!move) {
    if (!choosing) return button(t("sync.move.title"), () => setChoosing(true));
    return (
      <SettingsGroup>
        <h3>{t("sync.move.choose")}</h3>
        <p>{t("sync.move.empty")}</p>
        {!status.library?.cloud && (
          <>
            <p>{t("sync.cloud.description")}</p>
            {button(
              t("sync.cloud.continue"),
              () => api.syncMoveStart!({ mode: "cloud" }),
              !status.cloudAvailable
            )}
            {!status.cloudAvailable && <p>{t("sync.cloud.unconfigured")}</p>}
          </>
        )}
        <h3>{t("sync.cloud.own")}</h3>
        <p>{t("sync.privacy")}</p>
        <label className="flex items-center gap-2">
          {t("sync.move.region")}
          <select
            className="rounded border bg-input px-2 py-1"
            value={region}
            onChange={(event) => setRegion(event.target.value as SyncRegion)}
          >
            <option value="americas">{t("sync.region.americas")}</option>
            <option value="emea">{t("sync.region.emea")}</option>
            <option value="apac">{t("sync.region.apac")}</option>
          </select>
        </label>
        <p>{t("sync.move.access")}</p>
        <p>{t("sync.token")}</p>
        {onOpenTokens && button(t("sync.open"), onOpenTokens)}
        {button(t("sync.own"), () => api.syncMoveStart!({ mode: "own", region }))}
        {button(t("sync.cancel"), () => setChoosing(false))}
      </SettingsGroup>
    );
  }

  const { state, progress, pendingDevices } = move;
  const follower = move.role === "follower";
  const repair = move.error === "move_repair_needed" || state === "move_repair_needed";
  const failed = !!move.error || state === "failed";
  const switched = state === "switched";
  const complete = move.verified && (switched || state === "finished");
  const destination = move.target.mode === "cloud" ? t("sync.cloud.name") : t("sync.move.own");
  const setup = status.setup;
  const resumeSetup = state === "preparing" && setup && !setup.question && setup.status === "error";
  const formatted = (count: number) => count.toLocaleString("en");
  let message;
  if (state === "aborted") message = t("sync.move.aborted");
  else if (follower) {
    message = t(
      switched ? "sync.move.switched" : repair || failed ? "sync.move.moved" : "sync.move.follow",
      { destination }
    );
  } else if (complete) message = t("sync.move.verified");
  else if (!failed && !children) {
    if (state === "preparing") message = t("sync.move.preparing", { destination });
    else if (state === "verifying") message = t("sync.move.verifying");
    else if (state === "activated" || state === "finished") message = t("sync.move.switching");
    else
      message = t(progress.total === 1 ? "sync.move.movingSingle" : "sync.move.moving", {
        total: formatted(progress.total),
      });
  }
  return (
    <SettingsGroup variant="highlighted">
      <h2>{t("sync.move.title")}</h2>
      {message && <p role="status">{message}</p>}
      {children}
      {!follower && state === "copying" && progress.total > 0 && (
        <label className="flex items-center gap-3">
          <progress className="grow accent-primary" value={progress.copied} max={progress.total} />
          {t("sync.move.copied", {
            copied: formatted(progress.copied),
            total: formatted(progress.total),
          })}
        </label>
      )}
      {complete && !follower && <p>{t("sync.move.otherMacs")}</p>}
      {repair ? (
        <>
          <p role="alert">{t("sync.move.move_repair_needed")}</p>
          {onRepair && button(t("sync.add"), onRepair)}
        </>
      ) : (
        <>
          {failed && <SyncMoveError message={move.error || ""} />}
          {(failed || resumeSetup) && button(t("sync.resume"), () => api.syncMoveResume!())}
        </>
      )}
      {!follower &&
        move.canCancel &&
        button(t("sync.cancel"), async () => {
          await api.syncMoveCancel!();
          onCancel?.();
        })}
      {!follower && complete && move.canDeleteSource && (
        <div className="space-y-2 border-t pt-3">
          <p>{t("sync.move.oldCopy", { destination })}</p>
          {pendingDevices.length > 0 && (
            <>
              <p>{t("sync.move.pending")}</p>
              <ul className="list-disc pl-5">
                {pendingDevices.map((device) => (
                  <li key={device.id}>{device.name || t("sync.move.unnamed")}</li>
                ))}
              </ul>
            </>
          )}
          {typed === null ? (
            button(t("sync.move.delete"), () => setTyped(""))
          ) : (
            <div role="alertdialog" aria-label={t("sync.move.delete")} className="space-y-2">
              <label>
                {t("sync.move.confirm")}
                <Input
                  dir="ltr"
                  autoComplete="off"
                  value={typed}
                  onChange={(event) => setTyped(event.target.value)}
                />
              </label>
              {button(t("sync.cancel"), () => setTyped(null))}
              <Button
                variant="destructive"
                size="sm"
                disabled={busy || typed !== "DELETE"}
                onClick={() =>
                  void run(async () => {
                    await api.syncMoveDeleteSource!(typed);
                    setTyped(null);
                  })
                }
              >
                {t("sync.move.delete")}
              </Button>
            </div>
          )}
        </div>
      )}
      {(switched || state === "aborted") &&
        (!move.canDeleteSource || typed === null) &&
        button(t("common.dismiss"), () => api.syncMoveDismiss!())}
    </SettingsGroup>
  );
}

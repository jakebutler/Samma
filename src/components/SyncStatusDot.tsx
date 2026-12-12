import React from "react";
import { useTranslation } from "react-i18next";
import { syncIndicator, useSyncStatus } from "../stores/syncStore";

export default function SyncStatusDot({ open }: { open: () => void }) {
  const { t } = useTranslation();
  const status = useSyncStatus();
  const state = syncIndicator(status);
  if (!status || !state) return null;
  const label = t(
    ["rate_limited", "library_full", "cloud_unavailable"].includes(status.reason || "")
      ? `sync.cloud.${status.reason}`
      : `sync.dot.${state}`,
    {
      pending: status.pending,
      saved: status.safety?.saved || 0,
    }
  );
  return (
    <button
      type="button"
      onClick={open}
      title={label}
      aria-label={label}
      className="flex h-7 w-7 items-center justify-center rounded-full focus-visible:ring-2"
    >
      {state !== "idle" && (
        <span
          className={
            state === "syncing"
              ? "size-3 animate-spin rounded-full border-2 border-muted-foreground border-t-transparent"
              : `size-2 rounded-full ${state === "offline" ? "bg-muted-foreground" : "bg-amber-500"}`
          }
        />
      )}
    </button>
  );
}

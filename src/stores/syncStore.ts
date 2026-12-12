import { useSyncExternalStore } from "react";
import type { SyncStatus } from "../types/electron";

let current: SyncStatus | null = null;
const listeners = new Set<() => void>();
let unsubscribe: (() => void) | undefined;
let revision = 0;
function publish(status: SyncStatus) {
  revision++;
  current = status;
  listeners.forEach((listener) => listener());
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  if (listeners.size === 1) {
    const request = ++revision;
    unsubscribe = window.electronAPI?.onSyncStatusChanged?.(publish);
    void window.electronAPI
      ?.syncGetStatus?.()
      .then((status) => {
        if (request === revision) publish(status);
      })
      .catch(() => {});
  }
  return () => {
    listeners.delete(listener);
    if (!listeners.size) {
      revision++;
      unsubscribe?.();
      current = null;
    }
  };
}
export function useSyncStatus() {
  return useSyncExternalStore(
    subscribe,
    () => current,
    () => null
  );
}
export function syncIndicator(status: SyncStatus | null) {
  if (!status?.library) return null;
  if (
    status.state === "idle" &&
    (status.held ||
      status.attachmentStatus?.quota ||
      status.attachmentStatus?.pendingManifest?.length ||
      status.attachmentStatus?.missing.length)
  )
    return "needs_action";
  return status.state;
}

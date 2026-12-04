// Local-only fork: cloud sync is gone with the account surface. This module
// keeps the `syncService` shape its callers rely on while doing nothing: local
// SQLite stays the only note store, and the Markdown mirror needs no sync.
class NoopSyncService {
  /** The open-note signal existed to bias cloud pulls; there are none. */
  setNoteOpen(_open: boolean): void {}

  /** No cloud queue: a local write is already durable. */
  debouncedPush(_kind: "note" | "folder", _id: number | string): void {}

  /** No full pull/push to request. */
  requestSyncAll(_reason: string): void {}

  /** Sync can never run, so every guarded migration skips. */
  canSync(): boolean {
    return false;
  }

  /** Nothing to sync: report success so the toolbar shows a settled state. */
  syncSharedDictionaryNow(): Promise<"synced" | "failed"> {
    return Promise.resolve("synced");
  }

  /** The personal dictionary lives entirely in local SQLite — nothing to push. */
  syncDictionaryNow(): Promise<"synced" | "failed"> {
    return Promise.resolve("synced");
  }
}

export const syncService = new NoopSyncService();

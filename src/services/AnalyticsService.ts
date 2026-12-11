/** Refresh once on subscription and again when local analytics change. */
export function subscribeToAnalyticsRefresh(refresh: () => void | Promise<void>): () => void {
  let disposed = false;
  let running = false;
  let requested = false;

  const runRefresh = async (): Promise<void> => {
    if (disposed) return;
    if (running) {
      requested = true;
      return;
    }
    running = true;
    try {
      do {
        requested = false;
        try {
          await refresh();
        } catch (error) {
          console.error("Refreshing analytics failed:", error);
        }
      } while (!disposed && requested);
    } finally {
      running = false;
    }
  };

  const unsubscribe = window.electronAPI.onAnalyticsChanged?.(runRefresh);
  void runRefresh();
  return () => {
    disposed = true;
    unsubscribe?.();
  };
}

/**
 * Cookieless click tracking via Plausible. The Plausible script loads in
 * BaseLayout in production only, so on local dev and under ad blockers
 * `window.plausible` is absent and every helper here is a no-op.
 */

type PlausibleFn = (event: string, options?: { props?: Record<string, string> }) => void;

function plausible(): PlausibleFn | undefined {
  return (window as { plausible?: PlausibleFn }).plausible;
}

/** Send a named custom event to Plausible. */
export function trackEvent(name: string, props: Record<string, string> = {}): void {
  plausible()?.(name, { props });
}

/**
 * Click delegation for anchors tagged `data-analytics-event`, with optional
 * JSON props in `data-analytics-props`. Covers the DownloadPanel buttons,
 * which are created dynamically after a client-side fetch.
 */
export function trackTaggedClicks(): void {
  document.addEventListener("click", (event) => {
    const target =
      event.target instanceof Element ? event.target.closest<HTMLElement>("[data-analytics-event]") : null;
    if (!target) return;
    const name = target.dataset.analyticsEvent;
    if (!name) return;

    const raw = target.dataset.analyticsProps;
    const props: Record<string, string> = {};
    if (raw) {
      // A malformed static attribute is a build-time bug, not a visitor's
      // problem: track the bare event rather than dropping the click.
      try {
        const parsed: unknown = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          for (const [key, value] of Object.entries(parsed)) {
            if (typeof value === "string") props[key] = value;
          }
        }
      } catch {
        /* tracked without props */
      }
    }
    trackEvent(name, props);
  });
}

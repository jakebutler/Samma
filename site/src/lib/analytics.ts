/**
 * Cookieless click tracking via PostHog (no cookies, no localStorage, no
 * session recording — see src/pages/privacy.astro).
 *
 * Initialization is production-only: `initAnalytics()` is a no-op outside
 * `import.meta.env.PROD`, and the `import("posthog-js")` is dynamic, so the
 * library never reaches a dev build. The PostHog project token arrives via
 * `PUBLIC_POSTHOG_KEY` (public-by-design); with no key configured, init is
 * skipped silently and every helper below stays a no-op — the site works
 * untracked rather than erroring.
 */

type PostHog = {
  capture: (event: string, properties?: Record<string, unknown>) => void;
};

type PostHogModule = {
  posthog: {
    init: (token: string, options: Record<string, unknown>) => PostHog;
  };
};

let posthog: PostHog | undefined;
let initPromise: Promise<void> | undefined;

/** Initialize PostHog once (production only). Safe to call repeatedly. */
export function initAnalytics(): void {
  if (import.meta.env.PROD && !initPromise) {
    const key = import.meta.env.PUBLIC_POSTHOG_KEY;
    if (key) {
      initPromise = import("posthog-js").then((m: PostHogModule) => {
        posthog = m.posthog.init(key, {
          api_host: "https://us.i.posthog.com",
          // Cookieless by design: no cookies/localStorage/sessionStorage,
          // no consent banner required. Matches PostHog project settings.
          cookieless_mode: "always",
          request_batching: false,
          autocapture: false,
          capture_pageview: false,
          capture_pageleave: false,
          disable_session_recording: true,
        });
      });
      // A failed init must not break the page or the click delegation:
      // the site works untracked.
      initPromise.catch(() => {
        posthog = undefined;
      });
    }
  }
}

/** Send a named custom event to PostHog. Fire-and-forget; never throws. */
export function trackEvent(name: string, props: Record<string, string> = {}): void {
  // A fast click can arrive before the lazy SDK has loaded. Never block navigation.
  if (posthog) posthog.capture(name, props);
  else void initPromise?.then(() => posthog?.capture(name, props)).catch(() => {});
}

/**
 * Click delegation for anchors tagged `data-analytics-event`, with optional
 * JSON props in `data-analytics-props`. Covers the DownloadPanel buttons,
 * which are created dynamically after a client-side fetch.
 */
export function trackTaggedClicks(): void {
  // Keep campaign attribution on the hop to Install, without storing anything
  // or passing the visitor’s query string to external download hosts.
  const campaign = new URLSearchParams(location.search);
  for (const anchor of document.querySelectorAll<HTMLAnchorElement>('a[href$="/download/"]')) {
    const url = new URL(anchor.href);
    if (url.origin !== location.origin) continue;
    anchor.dataset.analyticsEvent = "Install: page CTA";
    for (const key of ["utm_source", "utm_medium", "utm_campaign", "utm_content"]) {
      const value = campaign.get(key);
      if (value && /^[a-z0-9_-]{1,100}$/i.test(value)) url.searchParams.set(key, value);
    }
    anchor.href = url.href;
  }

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

// Click-burst collapse (build spec Pillar 2: "Rapid click bursts inside a
// short window (suggest 800 ms) collapse to one screenshot — the last frame").
// Pure, so the listener manager collapses and the tests pin the window.
//
// A manual capture is authoritative step placement (the user pressed the
// hotkey on purpose): it is never dropped and it breaks a burst in progress.

export const DEFAULT_BURST_WINDOW_MS = 800;

// New captures retain the sleep-inclusive monotonic instant. Older manifests
// used the wall epoch to order shots at a shared WAV boundary.
export function compareCaptureOrder(a, b) {
  if (a.clockMs !== undefined && b.clockMs !== undefined)
    return a.clockMs - b.clockMs || (a.seq ?? 0) - (b.seq ?? 0);
  return (a.capturedAtMs ?? 0) - (b.capturedAtMs ?? 0) || (a.seq ?? 0) - (b.seq ?? 0);
}

/**
 * @param {Array<{ t: number, capturedAtMs?: number, source: "click" | "manual" }>} events
 * @param {{ burstWindowMs?: number }} [options]
 * @returns {Array<{ t: number, source: "click" | "manual" }>}
 */
export function collapseClickBursts(events, { burstWindowMs = DEFAULT_BURST_WINDOW_MS } = {}) {
  const collapsed = [];
  for (const event of [...events].sort((a, b) => a.t - b.t || compareCaptureOrder(a, b))) {
    const previous = collapsed.at(-1);
    const continuesBurst =
      event.source !== "manual" &&
      previous &&
      previous.source !== "manual" &&
      event.t - previous.t <= burstWindowMs &&
      (event.clockMs !== undefined && previous.clockMs !== undefined
        ? event.clockMs - previous.clockMs <= burstWindowMs
        : Math.abs((event.capturedAtMs ?? event.t) - (previous.capturedAtMs ?? previous.t)) <=
          burstWindowMs);
    // The last frame of a burst shows the state the user stopped on.
    if (continuesBurst) collapsed[collapsed.length - 1] = event;
    else collapsed.push(event);
  }
  return collapsed;
}

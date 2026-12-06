// Click-burst collapse (build spec Pillar 2: "Rapid click bursts inside a
// short window (suggest 800 ms) collapse to one screenshot — the last frame").
// Pure, so the listener manager collapses and the tests pin the window.
//
// A manual capture is authoritative step placement (the user pressed the
// hotkey on purpose): it is never dropped and it breaks a burst in progress.

export const DEFAULT_BURST_WINDOW_MS = 800;

/**
 * @param {Array<{ t: number, source: "click" | "manual" }>} events
 * @param {{ burstWindowMs?: number }} [options]
 * @returns {Array<{ t: number, source: "click" | "manual" }>}
 */
export function collapseClickBursts(events, { burstWindowMs = DEFAULT_BURST_WINDOW_MS } = {}) {
  const collapsed = [];
  for (const event of [...events].sort((a, b) => a.t - b.t)) {
    const previous = collapsed.at(-1);
    const continuesBurst =
      event.source !== "manual" &&
      previous &&
      previous.source !== "manual" &&
      event.t - previous.t <= burstWindowMs;
    // The last frame of a burst shows the state the user stopped on.
    if (continuesBurst) collapsed[collapsed.length - 1] = event;
    else collapsed.push(event);
  }
  return collapsed;
}

import { compareCaptureOrder } from "./clickBursts.js";

// Screenshot-to-transcript alignment (build spec, Pillar 2 — "the core
// technical problem"). Pure, so both the main process (session stop) and the
// renderer (tutorial generation) consume the same rules, and the rules are
// pinned by test.
//
// All times are milliseconds on the one session clock (recorder start = t0):
// whisper.cpp segment offsets and screenshot event stamps both arrive there.
// A screenshot belongs to the transcript segment whose time range contains its
// timestamp; a screenshot falling in silence attaches to the nearest following
// segment (the user typically clicks then narrates). Screenshots are never
// reordered relative to the narration: steps keep segment order, screenshots
// keep their own order within a step. Screenshots after the last segment have
// no following segment to join — the generator lists them in a "screenshots
// without narration" appendix instead of inventing steps.

/**
 * @param {Array<{ start: number, end: number, text: string }>} segments
 * @param {Array<{ t: number, screenshotPath: string, source: "click" | "manual" }>} screenshotEvents
 * @returns {{ steps: Array<{ segment: { start: number, end: number, text: string }, screenshots: Array<{ t: number, screenshotPath: string, source: "click" | "manual" }> }>, unattached: Array<{ t: number, screenshotPath: string, source: "click" | "manual" }> }}
 */
export function alignScreenshotsToSegments(segments, screenshotEvents) {
  const orderedSegments = [...segments].sort((a, b) => a.start - b.start);
  const orderedEvents = [...screenshotEvents].sort(
    (a, b) => a.t - b.t || compareCaptureOrder(a, b)
  );

  const screenshotsBySegment = new Map(orderedSegments.map((segment) => [segment, []]));
  const unattached = [];
  for (const event of orderedEvents) {
    const segment =
      orderedSegments.find((s) => event.t >= s.start && event.t < s.end) ??
      // Silence or a gap: the nearest following segment, never an earlier one.
      orderedSegments.find((s) => s.start >= event.t);
    if (segment) screenshotsBySegment.get(segment).push(event);
    else unattached.push(event);
  }

  const steps = orderedSegments
    .filter((segment) => screenshotsBySegment.get(segment).length > 0)
    .map((segment) => ({ segment, screenshots: screenshotsBySegment.get(segment) }));
  return { steps, unattached };
}

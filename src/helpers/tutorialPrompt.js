// Tutorial generation prompt (build spec Pillar 2: the local LLM rewrites the
// narration into a structured Markdown tutorial). Pure — the aligned event
// list from tutorialAlignment.js and the asset refs from tutorialAssets.js go
// in, the exact model request comes out, so tests pin what the model reads.
//
// The generator may DROP screenshots it judges redundant but never reorders
// them relative to the narration, and clicks with no narration nearby land in
// an appendix rather than invented steps.

export const TUTORIAL_TEMPLATE_CONTEXT =
  "Rewrite the narrated walkthrough into a readable Markdown tutorial: " +
  "steps in the order they were narrated, each step a short instruction " +
  "distilled from the narration, never a verbatim transcript. " +
  "Keep every image reference exactly as given, in its given place — never " +
  "move, add or rename image references. Drop an image only when consecutive " +
  "screenshots show the same screen state; never drop narration. " +
  "Omit the Prerequisites section when the narration names none.";

export const TUTORIAL_SECTIONS = [
  {
    heading: "Prerequisites",
    instruction:
      "Anything the viewer needs before starting (accounts, tools, versions), only if the narration mentions them.",
  },
  {
    heading: "Steps",
    instruction:
      "One subsection per narrated step, in narration order, with the step's screenshot references placed at the moment they were captured.",
  },
];

// The appendix heading for screenshots no narration covers; the trigger only
// includes this material when the alignment actually left screenshots behind.
export const TUTORIAL_APPENDIX_HEADING = "Screenshots without narration";

/**
 * Builds the model input from the aligned event list. Each screenshot in a
 * step carries its `ref` (the relative image path in the final Markdown) and
 * `nearUniform` when the capture looked blocked (DRM/black frame).
 * @param {{ steps: Array<{ segment: { start: number, end: number, text: string }, screenshots: Array<{ ref: string, nearUniform?: boolean }> }>, unattached: Array<{ ref: string, nearUniform?: boolean }> }} aligned
 * @returns {string} the material input for the model
 */
export function buildTutorialMaterial({ steps, unattached }) {
  const parts = [];
  for (const { segment, screenshots } of steps) {
    const narration = segment.text.trim();
    const images = screenshots
      .filter((screenshot) => screenshot.ref)
      .map((screenshot) =>
        screenshot.nearUniform
          ? `(${screenshot.ref}) [screenshot may be blocked or blank]`
          : `![screenshot](${screenshot.ref})`
      );
    parts.push([...(narration ? [narration] : []), ...images].join("\n"));
  }
  const appendix = unattached
    .filter((screenshot) => screenshot.ref)
    .map((screenshot) => `- (${screenshot.ref})`);
  if (appendix.length > 0) {
    parts.push(`## ${TUTORIAL_APPENDIX_HEADING}\n${appendix.join("\n")}`);
  }
  return parts.join("\n\n");
}

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  buildTutorialMaterial,
  TUTORIAL_APPENDIX_HEADING,
  TUTORIAL_SECTIONS,
  TUTORIAL_TEMPLATE_CONTEXT,
} = require("../../src/helpers/tutorialPrompt.js");

test("steps render narration with their screenshot refs in place", () => {
  const material = buildTutorialMaterial({
    steps: [
      {
        segment: { start: 0, end: 2000, text: "Open settings" },
        screenshots: [{ ref: "Tutorials-assets/shot-0001.png" }],
      },
      {
        segment: { start: 3000, end: 5000, text: "Click export" },
        screenshots: [{ ref: "Tutorials-assets/shot-0002.png" }],
      },
    ],
    unattached: [],
  });
  assert.match(material, /Open settings\n!\[screenshot\]\(Tutorials-assets\/shot-0001\.png\)/);
  assert.match(material, /Click export\n!\[screenshot\]\(Tutorials-assets\/shot-0002\.png\)/);
});

test("a near-uniform capture is flagged to the generator, not hidden", () => {
  const material = buildTutorialMaterial({
    steps: [
      {
        segment: { start: 0, end: 2000, text: "Play the DRM video" },
        screenshots: [{ ref: "t-assets/shot-0001.png", nearUniform: true }],
      },
    ],
    unattached: [],
  });
  assert.match(material, /shot-0001\.png.*blocked or blank/);
});

test("screenshots with no narration land in the appendix, never in steps", () => {
  const material = buildTutorialMaterial({ steps: [], unattached: [{ ref: "t-assets/x.png" }] });
  assert.match(material, new RegExp(TUTORIAL_APPENDIX_HEADING));
  assert.match(material, /\(t-assets\/x\.png\)/);
});

test("the sectioned template carries the never-reorder and drop rules", () => {
  const context = TUTORIAL_TEMPLATE_CONTEXT;
  assert.match(context, /never\s*\n?\s*.*move.*or rename image references|never/);
  assert.match(context, /Drop an image only when consecutive/);
  const headings = TUTORIAL_SECTIONS.map((section) => section.heading);
  assert.deepEqual(headings, ["Prerequisites", "Steps"]);
});

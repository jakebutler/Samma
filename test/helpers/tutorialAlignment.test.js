const test = require("node:test");
const assert = require("node:assert/strict");

const { alignScreenshotsToSegments } = require("../../src/helpers/tutorialAlignment.js");

// The spec's alignment rules, pinned (build spec Pillar 2, "the core technical
// problem"): contain-in-segment, silence → nearest following, appendix for
// what no segment covers, never reorder.

const segments = [
  { start: 0, end: 4000, text: "Open the settings panel" },
  { start: 6000, end: 10000, text: "Click the export button" },
  { start: 12000, end: 16000, text: "Choose the Markdown format" },
];

test("a screenshot inside a segment's range attaches to it", () => {
  const { steps, unattached } = alignScreenshotsToSegments(segments, [
    { t: 7000, screenshotPath: "/tmp/a.png", source: "click" },
  ]);
  assert.deepEqual(
    steps.map((step) => step.segment),
    segments
  );
  assert.equal(steps[1].segment.text, "Click the export button");
  assert.deepEqual(
    steps[1].screenshots.map((s) => s.screenshotPath),
    ["/tmp/a.png"]
  );
  assert.deepEqual(unattached, []);
});

test("a screenshot falling in silence attaches to the nearest following segment", () => {
  const { steps } = alignScreenshotsToSegments(segments, [
    { t: 4500, screenshotPath: "/tmp/b.png", source: "click" },
  ]);
  assert.equal(steps[1].screenshots.length, 1);
});

test("a screenshot before any narration attaches to the first segment", () => {
  const { steps } = alignScreenshotsToSegments(segments, [
    { t: 500, screenshotPath: "/tmp/c.png", source: "click" },
  ]);
  assert.equal(steps[0].screenshots.length, 1);
});

test("screenshots after the last segment go to the appendix, never invented into steps", () => {
  const { steps, unattached } = alignScreenshotsToSegments(segments, [
    { t: 17000, screenshotPath: "/tmp/d.png", source: "click" },
  ]);
  assert.deepEqual(
    steps,
    segments.map((segment) => ({ segment, screenshots: [] }))
  );
  assert.equal(unattached.length, 1);
  assert.equal(unattached[0].screenshotPath, "/tmp/d.png");
});

test("screenshots are never reordered relative to the narration", () => {
  const { steps } = alignScreenshotsToSegments(segments, [
    { t: 15500, screenshotPath: "/tmp/late.png", source: "click" },
    { t: 1000, screenshotPath: "/tmp/early.png", source: "click" },
    { t: 9000, screenshotPath: "/tmp/mid.png", source: "manual" },
  ]);
  assert.deepEqual(
    steps.map((step) => step.segment.text),
    ["Open the settings panel", "Click the export button", "Choose the Markdown format"]
  );
  assert.deepEqual(
    steps[1].screenshots.map((s) => s.screenshotPath),
    ["/tmp/mid.png"]
  );
});

test("several screenshots of one step keep their own order", () => {
  const { steps } = alignScreenshotsToSegments(segments, [
    { t: 9500, screenshotPath: "/tmp/second.png", source: "click" },
    { t: 6500, screenshotPath: "/tmp/first.png", source: "click" },
  ]);
  assert.deepEqual(
    steps[1].screenshots.map((s) => s.screenshotPath),
    ["/tmp/first.png", "/tmp/second.png"]
  );
});

test("a boundary timestamp belongs to the segment that starts there", () => {
  // [start, end) containment: t = 6000 is the second segment's first moment,
  // not a straggler of the first.
  const { steps } = alignScreenshotsToSegments(segments, [
    { t: 6000, screenshotPath: "/tmp/edge.png", source: "click" },
  ]);
  assert.equal(steps[1].screenshots.length, 1);
});

test("a session with no screenshots retains every narrated step", () => {
  const { steps, unattached } = alignScreenshotsToSegments(segments, []);
  assert.deepEqual(
    steps,
    segments.map((segment) => ({ segment, screenshots: [] }))
  );
  assert.deepEqual(unattached, []);
});

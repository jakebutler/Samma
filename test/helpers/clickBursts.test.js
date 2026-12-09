const test = require("node:test");
const assert = require("node:assert/strict");

const {
  collapseClickBursts,
  DEFAULT_BURST_WINDOW_MS,
} = require("../../src/helpers/clickBursts.js");

const click = (t) => ({ t, source: "click" });
const manual = (t) => ({ t, source: "manual" });

test("the default burst window is the spec's suggested 800 ms", () => {
  assert.equal(DEFAULT_BURST_WINDOW_MS, 800);
});

test("clicks inside the window collapse to the last frame", () => {
  const collapsed = collapseClickBursts([click(0), click(200), click(700)]);
  assert.deepEqual(collapsed, [click(700)]);
});

test("clicks past the window stay separate", () => {
  const collapsed = collapseClickBursts([click(0), click(801)]);
  assert.deepEqual(collapsed, [click(0), click(801)]);
});

test("a manual capture is never dropped and breaks a burst", () => {
  const collapsed = collapseClickBursts([click(0), click(300), manual(500), click(700)]);
  assert.deepEqual(collapsed, [click(300), manual(500), click(700)]);
});

test("a burst continued after a manual capture restarts from the manual frame", () => {
  const collapsed = collapseClickBursts([click(0), manual(400), click(800), click(1100)]);
  assert.deepEqual(collapsed, [click(0), manual(400), click(1100)]);
});

test("drags collapse to the state the user stopped on", () => {
  // A drag emits downs and moves; the frame worth keeping is the release.
  const collapsed = collapseClickBursts([
    click(100),
    click(150),
    click(210),
    click(260),
    click(320),
  ]);
  assert.deepEqual(collapsed, [click(320)]);
});

test("elapsed capture time keeps distinct clicks when the wall clock repeats", () => {
  const events = [
    { ...click(1000), capturedAtMs: 101000, clockMs: 51000 },
    { ...click(3000), capturedAtMs: 101050, clockMs: 53000 },
    { ...click(3100), capturedAtMs: 101150, clockMs: 53100 },
  ];
  assert.deepEqual(collapseClickBursts(events), [events[0], events[2]]);
});

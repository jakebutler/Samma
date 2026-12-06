const { test } = require("node:test");
const assert = require("node:assert");
const {
  recordCaptureEvent,
  collapsedEvents,
} = require("../../src/helpers/tutorialSession.js");

// The session-clock stamping and burst-collapse surface the generator
// consumes. The clock rule under test: a capture's t is its own epoch time
// (when the native event says it happened) minus the recorder's t0 — never
// receipt time.

function makeSession(startedAt) {
  return { startedAt, events: [] };
}

test("recordCaptureEvent stamps from the event's own epoch time when given", () => {
  const session = makeSession(1000);
  recordCaptureEvent(session, {
    screenshotPath: "/tmp/shot-0001.png",
    source: "click",
    at: 1500,
  });
  assert.strictEqual(session.events.length, 1);
  assert.strictEqual(session.events[0].t, 500);
  assert.strictEqual(session.events[0].source, "click");
  assert.strictEqual(session.events[0].screenshotPath, "/tmp/shot-0001.png");
});

test("recordCaptureEvent defaults to now and keeps the nearUniform flag", () => {
  const session = makeSession(Date.now() - 1000);
  recordCaptureEvent(session, {
    screenshotPath: "/tmp/shot-0002.png",
    source: "manual",
    nearUniform: true,
  });
  const [event] = session.events;
  assert.ok(event.t >= 0 && event.t < 60_000, "stamp is session-relative and fresh");
  assert.strictEqual(event.source, "manual");
  assert.strictEqual(event.nearUniform, true);
});

test("collapsedEvents keeps clicks apart outside the burst window", () => {
  const events = [
    { t: 0, screenshotPath: "a.png", source: "click" },
    { t: 2_000, screenshotPath: "b.png", source: "click" },
  ];
  const collapsed = collapsedEvents(events);
  assert.strictEqual(collapsed.length, 2);
});

test("collapsedEvents collapses a click burst to the last frame", () => {
  const events = [
    { t: 100, screenshotPath: "a.png", source: "click" },
    { t: 300, screenshotPath: "b.png", source: "click" },
    { t: 700, screenshotPath: "c.png", source: "click" },
  ];
  const collapsed = collapsedEvents(events);
  assert.strictEqual(collapsed.length, 1);
  assert.strictEqual(collapsed[0].screenshotPath, "c.png");
});

test("collapsedEvents never collapses a manual capture", () => {
  const events = [
    { t: 100, screenshotPath: "a.png", source: "click" },
    { t: 200, screenshotPath: "m.png", source: "manual" },
    { t: 300, screenshotPath: "b.png", source: "click" },
  ];
  const collapsed = collapsedEvents(events);
  assert.strictEqual(collapsed.length, 3);
  assert.strictEqual(collapsed[0].screenshotPath, "a.png");
  assert.strictEqual(collapsed[1].screenshotPath, "m.png");
  assert.strictEqual(collapsed[2].screenshotPath, "b.png");
});

test("collapsedEvents does not mutate the raw event record", () => {
  const events = [
    { t: 100, screenshotPath: "a.png", source: "click" },
    { t: 150, screenshotPath: "b.png", source: "click" },
  ];
  collapsedEvents(events);
  assert.strictEqual(events.length, 2);
});

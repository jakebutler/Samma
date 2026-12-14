const test = require("node:test");
const assert = require("node:assert/strict");

const { MAX_SPEAKER_COUNT } = require("../../src/constants/speakerDetection.json");
const { resolveLiveSpeakerLimit, autoDisplayCount } = require("../../src/helpers/liveSpeakerLimit");

test("a count set on the stepper is exact, even below the speakers found", () => {
  const limit = resolveLiveSpeakerLimit({ expectedCount: 3, explicit: true }, 4);
  assert.equal(limit.maxSpeakers, 2);
  assert.equal(limit.gated, true);
  assert.equal(limit.undercountCue, true);
});

test("a count from attendees is a floor, not a fold ceiling", () => {
  const empty = resolveLiveSpeakerLimit({ expectedCount: 3 }, 0);
  assert.equal(empty.floor, 2);
  assert.equal(empty.maxSpeakers, MAX_SPEAKER_COUNT - 1);
  assert.equal(empty.gated, true);
  assert.equal(empty.overCap, "hold");

  const found = resolveLiveSpeakerLimit({ expectedCount: 3 }, 4);
  assert.ok(found.maxSpeakers >= 4);
  assert.equal(found.overCap, "hold");
});

test("automatic is uncapped and gated", () => {
  const limit = resolveLiveSpeakerLimit({ expectedCount: 2, auto: true }, 0);
  assert.equal(limit.maxSpeakers, MAX_SPEAKER_COUNT - 1);
  assert.equal(limit.gated, true);
  assert.equal(limit.floor, MAX_SPEAKER_COUNT - 1);
});

test("an explicit count of one remote speaker stays exact and ungated", () => {
  for (const expectedCount of [1, 2]) {
    const limit = resolveLiveSpeakerLimit({ expectedCount, explicit: true });
    assert.equal(limit.maxSpeakers, 1);
    assert.equal(limit.gated, false);
  }
});

test("an invite count of one remote speaker holds the next voice instead of folding it", () => {
  const limit = resolveLiveSpeakerLimit({ expectedCount: 2 }, 0);
  assert.equal(limit.floor, 1);
  assert.equal(limit.maxSpeakers, MAX_SPEAKER_COUNT - 1);
  assert.equal(limit.gated, true);
  assert.equal(limit.overCap, "hold");
});

test("the display count is you plus the speakers found, from 2 to 8", () => {
  assert.deepEqual([0, 1, 3, 7, 9].map(autoDisplayCount), [2, 2, 4, 8, 8]);
});

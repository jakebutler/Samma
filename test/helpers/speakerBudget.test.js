const test = require("node:test");
const assert = require("node:assert/strict");

const { MAX_SPEAKER_COUNT } = require("../../src/constants/speakerDetection.json");
const { resolveSpeakerBudget } = require("../../src/helpers/speakerBudget");

const room = { email: "board@resource.calendar.google.com", resource: true, displayName: "Board" };
const alice = { email: "alice@example.com", displayName: "Alice" };
const me = { email: "me@example.com", self: true };

test("one shared invite email holds a second remote voice instead of folding it", () => {
  const budget = resolveSpeakerBudget({
    mode: "invite",
    expectedCount: 2,
    inviteContacts: [me, { email: "family@example.com", displayName: "Family" }],
    remoteVoices: 2,
  });
  assert.equal(budget.remoteFloor, 1);
  assert.equal(budget.foldCeiling, MAX_SPEAKER_COUNT - 1);
  assert.equal(budget.overCapPromotion, "hold");
  assert.equal(budget.undercountCue, true);
  assert.equal(budget.gated, true);
  assert.equal(budget.overflow, "unnamed-fold");
});

test("known people under one invite address raise the floor", () => {
  const budget = resolveSpeakerBudget({
    mode: "invite",
    inviteContacts: [me, { email: "family@example.com", displayName: "Family" }],
    knownPeople: ["person-dad", "person-brother"],
    remoteVoices: 2,
  });
  assert.equal(budget.remoteFloor, 2);
  assert.equal(budget.foldCeiling, MAX_SPEAKER_COUNT - 1);
  assert.equal(budget.undercountCue, false);
  const over = resolveSpeakerBudget({
    mode: "invite",
    inviteContacts: [me, { email: "family@example.com", displayName: "Family" }],
    knownPeople: ["person-dad", "person-brother"],
    remoteVoices: 3,
  });
  assert.equal(over.undercountCue, true);
});

test("an explicit stepper stays exact and cues instead of moving the count", () => {
  const budget = resolveSpeakerBudget({
    mode: "explicit",
    expectedCount: 2,
    confirmedRemote: 3,
    remoteVoices: 3,
  });
  assert.equal(budget.remoteFloor, 1);
  assert.equal(budget.foldCeiling, 1);
  assert.equal(budget.undercountCue, true);
  assert.equal(budget.expectedCount, undefined);
});

test("an invite floor never drops the fold ceiling below voices already confirmed", () => {
  const budget = resolveSpeakerBudget({
    mode: "invite",
    expectedCount: 2,
    confirmedRemote: 4,
  });
  assert.ok(budget.foldCeiling >= 4);
});

test("a room beside one person is not a one-to-one auto-label", () => {
  const budget = resolveSpeakerBudget({
    mode: "invite",
    inviteContacts: [me, alice, room],
    remoteVoices: 1,
  });
  assert.equal(budget.hasRoom, true);
  assert.equal(budget.oneToOne, false);
  assert.equal(budget.autoLabel, false);
  assert.equal(budget.remoteFloor, 1);
});

test("two known people on one invite are not a one-to-one", () => {
  const budget = resolveSpeakerBudget({
    mode: "invite",
    inviteContacts: [me, { email: "family@example.com", displayName: "Family" }],
    knownPeople: ["person-dad", "person-brother"],
    remoteVoices: 1,
  });
  assert.equal(budget.oneToOne, false);
  assert.equal(budget.autoLabel, false);
  assert.equal(budget.remoteFloor, 2);
});

test("one-to-one auto-label needs exactly one remote voice and no room", () => {
  const alone = resolveSpeakerBudget({
    mode: "invite",
    inviteContacts: [me, alice],
    remoteVoices: 1,
  });
  assert.equal(alone.autoLabel, true);
  const second = resolveSpeakerBudget({
    mode: "invite",
    inviteContacts: [me, alice],
    remoteVoices: 2,
  });
  assert.equal(second.autoLabel, false);
  assert.equal(second.oneToOne, false);
});

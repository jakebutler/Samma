const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const path = require("node:path");

const {
  HOUSEHOLD,
  SHARED_ROOM,
  cosine,
  nearestPrototype,
} = require("../../scripts/eval/lib/speakerIdentityFixtures");
const {
  gateSameContact,
  gateOverCapPromotion,
} = require("../../src/helpers/speakerIdentityThresholds");

test("household Dad and Brother are a close pair, and conservative mode does not confirm them", () => {
  const dadBrother = cosine(HOUSEHOLD.prototypes.dad, HOUSEHOLD.prototypes.brother);
  const dadMom = cosine(HOUSEHOLD.prototypes.dad, HOUSEHOLD.prototypes.mom);
  assert.ok(dadBrother > 0.9);
  assert.ok(dadBrother > dadMom + 0.5);

  const dad = nearestPrototype(
    HOUSEHOLD.samples.find((sample) => sample.id === "dad-a"),
    HOUSEHOLD.prototypes
  );
  assert.equal(dad.person, "dad");
  assert.equal(gateSameContact(dad.lead), "offer");

  const guest = HOUSEHOLD.samples.find((sample) => sample.overCap);
  const guestMatch = nearestPrototype(guest, HOUSEHOLD.prototypes);
  assert.equal(gateOverCapPromotion(guestMatch.score), "hold");
});

test("a shared-room blend is not a person", () => {
  assert.equal(SHARED_ROOM.blend.person, null);
  const match = nearestPrototype({ ...SHARED_ROOM.blend, person: null }, SHARED_ROOM.prototypes);
  assert.ok(match.score > 0.5);
});

test("speaker-identity --check accepts the committed conservative fixtures", () => {
  const repoRoot = path.join(__dirname, "..", "..");
  execFileSync(process.execPath, ["scripts/eval/run-speaker-identity-eval.js", "--check"], {
    cwd: repoRoot,
  });
});

#!/usr/bin/env node
// Household and shared-room threshold report (#83).
//
//   npm run eval:speaker-identity
//   npm run eval:speaker-identity -- --check
//
// Synthetic vectors, runnable in CI with no model and no audio download.
// --check fails unless the constants are still the conservative defaults and
// the household pair is close enough to be the false-confirm hazard. Measured
// thresholds are a later change, after a real corpus is scored (docs/eval-harness.md).

const {
  MODE,
  COHERENT_CORE_MIN_SIM,
  gateOverCapPromotion,
  gateSameContact,
  gateSweepAutoMove,
} = require("../../src/helpers/speakerIdentityThresholds");
const {
  HOUSEHOLD,
  SHARED_ROOM,
  cosine,
  nearestPrototype,
} = require("./lib/speakerIdentityFixtures");

function reportCase(fixture) {
  const rows = fixture.samples.map((sample) => {
    const match = nearestPrototype(sample, fixture.prototypes);
    return {
      fixture: fixture.id,
      sample: sample.id,
      labeled: sample.person,
      nearest: match.person,
      score: Number(match.score.toFixed(4)),
      lead: Number(match.lead.toFixed(4)),
      sameContact: gateSameContact(match.lead),
      overCap: sample.overCap ? gateOverCapPromotion(match.score) : null,
      sweep: gateSweepAutoMove(match.score, match.lead),
    };
  });
  if (fixture.blend) {
    const match = nearestPrototype({ ...fixture.blend, person: null }, fixture.prototypes);
    rows.push({
      fixture: fixture.id,
      sample: fixture.blend.id,
      labeled: null,
      nearest: match.person,
      score: Number(match.score.toFixed(4)),
      lead: Number(match.lead.toFixed(4)),
      sameContact: "not-a-person",
      overCap: null,
      sweep: "not-a-person",
    });
  }
  return rows;
}

function householdHazard() {
  const dad = HOUSEHOLD.prototypes.dad;
  const brother = HOUSEHOLD.prototypes.brother;
  const mom = HOUSEHOLD.prototypes.mom;
  return {
    dadBrother: cosine(dad, brother),
    dadMom: cosine(dad, mom),
  };
}

function check() {
  const problems = [];
  if (MODE !== "conservative") {
    problems.push(`MODE is ${MODE}; measured thresholds are not recorded yet`);
  }
  const { dadBrother, dadMom } = householdHazard();
  if (!(dadBrother > 0.9)) problems.push(`Dad/Brother cosine ${dadBrother} is not a close pair`);
  if (!(dadBrother > dadMom + 0.5)) problems.push("Dad is not far closer to Brother than to Mom");
  if (!(dadBrother >= COHERENT_CORE_MIN_SIM)) {
    problems.push(
      "the close pair sits under COHERENT_CORE_MIN_SIM, so the fixture no longer stresses it"
    );
  }
  const dadSample = HOUSEHOLD.samples.find((sample) => sample.id === "dad-a");
  const dadMatch = nearestPrototype(dadSample, HOUSEHOLD.prototypes);
  if (gateSameContact(dadMatch.lead) !== "offer") {
    problems.push("conservative mode confirmed a same-contact match");
  }
  if (gateOverCapPromotion(0.99) !== "hold")
    problems.push("conservative mode promoted an over-cap voice");
  if (gateSweepAutoMove(0.99, 0.5) !== "offer")
    problems.push("conservative mode auto-moved a sweep");
  if (SHARED_ROOM.blend.person !== null) problems.push("the room blend is labeled as a person");
  if (problems.length > 0) {
    console.error(problems.join("\n"));
    process.exit(1);
  }
  console.log("speaker-identity fixtures match the conservative defaults");
}

function main() {
  if (process.argv.includes("--check")) {
    check();
    return;
  }
  const rows = [...reportCase(HOUSEHOLD), ...reportCase(SHARED_ROOM)];
  console.log(`mode ${MODE}`);
  console.table(rows);
  const { dadBrother, dadMom } = householdHazard();
  console.log(
    `household cosine dad~brother ${dadBrother.toFixed(4)}, dad~mom ${dadMom.toFixed(4)}`
  );
}

main();

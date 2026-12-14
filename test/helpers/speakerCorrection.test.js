const test = require("node:test");
const assert = require("node:assert/strict");

const { EMBEDDING_DIM } = require("../../src/constants/speakerDetection.json");
const { planSpeakerCorrection } = require("../../src/helpers/speakerCorrection");
const { planCorrectionSweep } = require("../../src/helpers/speakerCorrectionSweep");
const { cosineSimilarity } = require("../../src/helpers/voiceLedger");
const { COHERENT_CORE_MIN_SIM } = require("../../src/helpers/speakerIdentityThresholds");

const ones = () => new Float32Array(EMBEDDING_DIM).fill(1);
const zeros = () => new Float32Array(EMBEDDING_DIM).fill(0);
const near = () => {
  const values = ones();
  values[0] = 0.9;
  return values;
};

const line = (id, speaker, startMs, endMs, extra = {}) => ({
  id,
  speaker,
  text: id,
  source: "system",
  startMs,
  endMs,
  ...extra,
});

const evidence = (id, clusterId, startMs, endMs, embedding) => ({
  id,
  clusterId,
  startMs,
  endMs,
  embedding,
  noteId: 7,
});

test("a line correction trains the coherent core and still unlearns the rest by evidence id", () => {
  const dad = ones();
  const other = zeros();
  assert.ok(cosineSimilarity(near(), dad) >= COHERENT_CORE_MIN_SIM);
  assert.ok(cosineSimilarity(other, dad) < COHERENT_CORE_MIN_SIM);
  const plan = planSpeakerCorrection({
    noteId: 7,
    intent: "reassign",
    speakerId: "speaker_1",
    segmentIds: ["dad-1", "dad-2"],
    personId: "person-dad",
    displayName: "Dad",
    loserPersonId: "person-brother",
    segments: [
      line("dad-1", "speaker_1", 0, 1000),
      line("dad-2", "speaker_1", 1000, 2000),
      line("bro", "speaker_2", 2000, 3000, { speakerLockKind: "user-label" }),
      line("locked", "speaker_2", 3000, 4000, { speakerLockKind: "user-line" }),
    ],
    evidence: [
      evidence("core-a", "speaker_1", 0, 1000, dad),
      evidence("core-b", "speaker_1", 1000, 2000, near()),
      evidence("aside", "speaker_1", 0, 1000, other),
    ],
    clusterEmbeddings: { speaker_2: dad },
  });

  assert.equal(plan.lockKind, "user-line");
  assert.equal(plan.voiceLearned, true);
  assert.deepEqual(plan.ledger.additions.map((row) => row.evidenceKey).sort(), [
    "core-a",
    "core-b",
  ]);
  assert.ok(plan.ledger.evidenceKeys.includes("aside"));
  assert.equal(plan.ledger.veto, true);
  assert.equal(plan.ledger.loserPersonId, "person-brother");
  assert.equal(plan.segments.find((row) => row.id === "dad-1").speakerLockKind, "user-line");
  assert.equal(plan.nameOnlyEvidenceIds.includes("aside"), true);

  const sweep = planCorrectionSweep({
    lines: plan.sweepLines,
    correctedEmbedding: plan.correctedEmbedding,
  });
  assert.equal(sweep.writesLedger, false);
  assert.equal(Object.hasOwn(sweep, "additions"), false);
  assert.ok(sweep.moves.some((move) => move.segmentId === "bro"));
  assert.equal(
    sweep.moves.some((move) => move.segmentId === "locked"),
    false
  );
  assert.ok(sweep.moves.every((move) => move.tier === "offer"));
});

test("a whole-voice rename locks user-label and does not sweep", () => {
  const plan = planSpeakerCorrection({
    noteId: 7,
    intent: "rename",
    speakerId: "speaker_1",
    personId: "person-dad",
    displayName: "Dad",
    segments: [line("a", "speaker_1", 0, 1000), line("b", "speaker_1", 1000, 2000)],
    evidence: [evidence("e", "speaker_1", 0, 1000, ones())],
  });
  assert.equal(plan.lockKind, "user-label");
  assert.equal(plan.scope, "voice");
  assert.equal(plan.sweepLines.length, 0);
  assert.ok(plan.segments.every((row) => row.speakerLockKind === "user-label"));
});

test("name-only correction still unlearns by evidence id and reports that the voice was not learned", () => {
  const plan = planSpeakerCorrection({
    noteId: 4,
    intent: "reassign",
    speakerId: "speaker_1",
    segmentIds: ["only"],
    personId: "person-dad",
    displayName: "Dad",
    loserPersonId: "person-brother",
    segments: [line("only", "speaker_1", 0, 1000)],
    evidence: [{ id: "untimed", clusterId: "speaker_1", embedding: ones(), noteId: 4 }],
  });
  assert.equal(plan.voiceLearned, false);
  assert.equal(plan.ledger.additions.length, 0);
  assert.ok(plan.ledger.evidenceKeys.includes("untimed"));
  assert.equal(plan.ledger.veto, true);
});

test("the sweep planner has no ledger write handle and ignores email", () => {
  const sweep = planCorrectionSweep({
    correctedEmbedding: ones(),
    lines: [
      {
        segmentId: "mail",
        lockKind: null,
        embedding: ones(),
        email: "family@example.com",
      },
    ],
  });
  assert.equal(sweep.writesLedger, false);
  assert.equal(sweep.moves.length, 1);
  assert.equal(sweep.moves[0].tier, "offer");
  assert.equal(sweep.moves[0].email, undefined);
});

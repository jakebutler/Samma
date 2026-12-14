const test = require("node:test");
const assert = require("node:assert/strict");

const { EMBEDDING_DIM, EMBEDDING_VERSION } = require("../../src/constants/speakerDetection.json");
const {
  CORRECTION_UNDO_MS,
  canTrain,
  isRemoteEnrollment,
  isRecorderSelf,
  countsTowardPrototype,
  prototype,
  planCorrection,
  applyCorrection,
  undoCorrection,
  corroborationAllowed,
  applyCorroboration,
  matchVoice,
  recognizeVoice,
  classifyLegacyLock,
  planLegacySamples,
  legacyOwnerAccount,
} = require("../../src/helpers/voiceLedger");

const ones = () => new Float32Array(EMBEDDING_DIM).fill(1);
const zeros = () => new Float32Array(EMBEDDING_DIM).fill(0);
const axis = (side) => {
  const values = new Float32Array(EMBEDDING_DIM);
  for (let i = 0; i < EMBEDDING_DIM; i++) values[i] = i < EMBEDDING_DIM / 2 ? side : 1 - side;
  return values;
};
const almost = () => {
  const values = ones();
  values[0] = 0;
  return values;
};

let seq = 0;
const nextId = () => `id-${++seq}`;

function sample(overrides) {
  return {
    id: overrides.id,
    personId: overrides.personId,
    evidenceKey: overrides.evidenceKey || "e1",
    evidenceId: overrides.evidenceId ?? overrides.evidenceKey ?? "e1",
    noteId: overrides.noteId ?? 1,
    speakerId: overrides.speakerId ?? "speaker_1",
    embedding: overrides.embedding || ones(),
    embeddingVersion: overrides.embeddingVersion ?? EMBEDDING_VERSION,
    provenance: overrides.provenance || "user_voice",
    polarity: overrides.polarity || "positive",
    corroborated: overrides.corroborated === true,
    retiredAt: overrides.retiredAt ?? null,
    source: overrides.source ?? null,
  };
}

function liveProjection(samples) {
  return samples
    .filter((row) => row.retiredAt == null && row.polarity !== "negative")
    .map((row) => ({
      id: row.id,
      personId: row.personId,
      evidenceKey: row.evidenceKey,
      provenance: row.provenance,
      embedding: Array.from(row.embedding),
    }))
    .sort((a, b) => (a.id < b.id ? -1 : 1));
}

test("prototype is the same whatever order the live samples arrive in", () => {
  const first = sample({
    id: "b",
    personId: "p",
    evidenceKey: "e2",
    provenance: "legacy_user",
    embedding: axis(0),
  });
  const second = sample({
    id: "a",
    personId: "p",
    evidenceKey: "e1",
    provenance: "user_voice",
    embedding: axis(1),
  });
  assert.deepEqual(prototype([first, second]), prototype([second, first]));
  assert.ok(prototype([first, second]));
});

test("undo restores the prior live set byte for byte", () => {
  const kept = sample({ id: "keep", personId: "winner", evidenceKey: "other", embedding: axis(1) });
  const prior = sample({ id: "old", personId: "loser", evidenceKey: "e1", embedding: ones() });
  const before = [kept, prior];
  const bystander = Array.from(kept.embedding);
  const plan = planCorrection({
    samples: before,
    winnerPersonId: "winner",
    loserPersonId: "loser",
    additions: [
      {
        evidenceKey: "e1",
        personId: "winner",
        embedding: zeros(),
        embeddingVersion: EMBEDDING_VERSION,
        provenance: "user_voice",
      },
    ],
    veto: true,
    source: "user_voice",
  });
  assert.deepEqual(plan.retireIds, ["old"]);
  assert.equal(plan.negatives.length, 1);
  assert.equal(plan.negatives[0].provenance, "user_rejected");
  assert.equal(plan.negatives[0].polarity, "negative");
  const applied = applyCorrection(before, plan, {
    now: 1_000,
    correctionId: "c1",
    id: nextId,
  });
  assert.deepEqual(Array.from(kept.embedding), bystander);
  const undone = undoCorrection(applied.samples, applied.correction, 1_000 + 1);
  assert.equal(undone.undone, true);
  assert.deepEqual(liveProjection(undone.samples), liveProjection(before));
  const expired = undoCorrection(applied.samples, applied.correction, 1_000 + CORRECTION_UNDO_MS);
  assert.equal(expired.reason, "expired");
});

test("a voice correction retires cluster-keyed samples listed beside the new evidence", () => {
  const cluster = sample({
    id: "cluster",
    personId: "winner",
    evidenceKey: "cluster:4:speaker_1",
    provenance: "legacy_auto",
  });
  const other = sample({
    id: "other",
    personId: "loser",
    evidenceKey: "cluster:4:speaker_1",
    provenance: "auto_invite",
  });
  const plan = planCorrection({
    samples: [cluster, other],
    evidenceKeys: ["evidence-1", "cluster:4:speaker_1"],
    winnerPersonId: "winner",
    additions: [
      {
        evidenceKey: "evidence-1",
        personId: "winner",
        embedding: ones(),
        embeddingVersion: EMBEDDING_VERSION,
        provenance: "user_voice",
      },
    ],
    source: "user_voice",
  });
  assert.deepEqual(plan.retireIds.sort(), ["cluster", "other"]);
});

test("a name-only correction still retires the previous person's samples", () => {
  const prior = sample({ id: "old", personId: "loser", evidenceKey: "e1" });
  const plan = planCorrection({
    samples: [prior],
    evidenceKeys: ["e1"],
    winnerPersonId: "winner",
    loserPersonId: "loser",
    additions: [],
    source: "user_lines",
  });
  assert.deepEqual(plan.retireIds, ["old"]);
  assert.deepEqual(plan.additions, []);
  const applied = applyCorrection([prior], plan, { now: 5, correctionId: "c", id: nextId });
  assert.deepEqual(liveProjection(applied.samples), []);
});

test("canTrain refuses auto-match, sweeps, and retroactive mapping", () => {
  for (const source of [
    "auto_match",
    "sweep_auto_move",
    "sweep_offer_accepted",
    "retroactive_mapping",
    "auto_invite",
    "live_centroid",
  ]) {
    assert.equal(canTrain(source), false, source);
    assert.equal(
      planCorrection({ source, winnerPersonId: "p", samples: [] }).reason,
      "not_user",
      source
    );
  }
  assert.equal(canTrain("user_voice"), true);
  assert.equal(canTrain("user_lines"), true);
});

test("provisional and legacy samples count only once a user corroborates", () => {
  const provisional = sample({
    id: "p",
    personId: "ada",
    provenance: "auto_invite",
    noteId: 4,
    embedding: ones(),
  });
  assert.equal(countsTowardPrototype(provisional), false);
  assert.equal(corroborationAllowed("auto_match"), false);
  assert.equal(corroborationAllowed("sweep_auto_move"), false);
  assert.equal(corroborationAllowed("retroactive_mapping"), false);
  assert.equal(corroborationAllowed("accept_label"), true);
  assert.deepEqual(applyCorroboration([provisional], { action: "auto_match", personId: "ada" }), [
    provisional,
  ]);
  const accepted = applyCorroboration([provisional], {
    action: "accept_label",
    personId: "ada",
    noteId: 4,
  });
  assert.equal(accepted[0].corroborated, true);
  assert.equal(countsTowardPrototype(accepted[0]), true);
  const elsewhere = sample({
    id: "q",
    personId: "ada",
    provenance: "legacy_auto",
    noteId: 9,
  });
  assert.equal(
    applyCorroboration([elsewhere], { action: "accept_label", personId: "ada", noteId: 4 })[0]
      .corroborated,
    false
  );
  assert.equal(
    applyCorroboration([elsewhere], {
      action: "correction",
      personId: "ada",
      noteId: 4,
      evidenceEmbeddings: [ones()],
    })[0].corroborated,
    true
  );
  const foreign = sample({
    id: "f",
    personId: "ada",
    provenance: "legacy_auto",
    embedding: zeros(),
  });
  assert.equal(
    applyCorroboration([foreign], {
      action: "correction",
      personId: "ada",
      evidenceEmbeddings: [ones()],
    })[0].corroborated,
    false
  );
  assert.equal(
    applyCorroboration([elsewhere], { action: "correction", personId: "ada" })[0].corroborated,
    false
  );
  assert.equal(
    countsTowardPrototype(sample({ id: "u", personId: "ada", provenance: "legacy_user" })),
    true
  );
  assert.equal(
    countsTowardPrototype(
      sample({ id: "n", personId: "ada", provenance: "user_rejected", polarity: "negative" })
    ),
    false
  );
});

test("an older embedding version is kept and left out of the prototype", () => {
  const stale = sample({
    id: "old",
    personId: "ada",
    embeddingVersion: EMBEDDING_VERSION - 1,
    embedding: zeros(),
  });
  const current = sample({ id: "new", personId: "ada", embedding: ones() });
  assert.equal(stale.retiredAt, null);
  assert.equal(current.retiredAt, null);
  assert.deepEqual(prototype([stale, current]), ones());
  assert.equal(countsTowardPrototype(stale), false);
});

test("legacy provenance follows coherence and the lock, not the centroid", () => {
  const coherent = planLegacySamples({
    rows: [
      {
        personId: "ada",
        noteId: 1,
        speakerId: "speaker_1",
        displayName: "Ada",
        embedding: ones(),
        embeddingVersion: EMBEDDING_VERSION,
      },
    ],
    transcriptsByNoteId: { 1: [{ speaker: "speaker_1", speakerLocked: true }] },
  });
  assert.equal(coherent[0].provenance, "legacy_user");
  assert.equal(coherent[0].lockKind, "user-label");
  assert.deepEqual(Array.from(coherent[0].embedding), Array.from(ones()));

  const polluted = planLegacySamples({
    rows: [
      {
        personId: "ada",
        noteId: 1,
        speakerId: "speaker_1",
        displayName: "Ada",
        embedding: axis(1),
        embeddingVersion: EMBEDDING_VERSION,
      },
      {
        personId: "ada",
        noteId: 2,
        speakerId: "speaker_1",
        displayName: "Ada",
        embedding: axis(0),
        embeddingVersion: EMBEDDING_VERSION,
      },
    ],
    transcriptsByNoteId: {
      1: [{ speaker: "speaker_1", speakerLocked: true }],
      2: [{ speaker: "speaker_1", speakerLocked: true }],
    },
  });
  assert.deepEqual(
    polluted.map((row) => row.provenance),
    ["legacy_auto", "legacy_auto"]
  );

  const unlabeled = planLegacySamples({
    rows: [
      {
        personId: "ada",
        noteId: 3,
        speakerId: "speaker_2",
        displayName: "Ada",
        embedding: ones(),
        embeddingVersion: EMBEDDING_VERSION,
      },
    ],
    transcriptsByNoteId: { 3: [{ speaker: "speaker_2", speakerName: "Ada", source: "system" }] },
  });
  assert.equal(unlabeled[0].provenance, "legacy_auto");
  assert.equal(unlabeled[0].lockKind, null);

  const lines = planLegacySamples({
    rows: [
      {
        personId: "ada",
        noteId: 4,
        speakerId: "speaker_3",
        displayName: "Ada",
        embedding: ones(),
        embeddingVersion: EMBEDDING_VERSION,
      },
    ],
    transcriptsByNoteId: {
      4: [{ speaker: "speaker_3", speakerNameFromUser: true }, { speaker: "speaker_3" }],
    },
  });
  assert.equal(lines[0].lockKind, "user-line");
  assert.equal(lines[0].provenance, "legacy_user");
  assert.equal(classifyLegacyLock(null, "speaker_1"), null);
  assert.equal(classifyLegacyLock([], "speaker_1"), null);

  const noLock = planLegacySamples({
    rows: [
      {
        personId: "ada",
        noteId: 8,
        speakerId: "speaker_1",
        displayName: "Ada",
        embedding: ones(),
        embeddingVersion: EMBEDDING_VERSION,
      },
    ],
  });
  assert.equal(noLock[0].lockKind, null);
  assert.equal(noLock[0].provenance, "legacy_auto");

  const near = ones();
  const core = planLegacySamples({
    rows: [0, 1, 2, 3].map((noteId) => ({
      personId: "ada",
      noteId,
      speakerId: "speaker_1",
      displayName: "Ada",
      embedding: noteId === 3 ? axis(0) : near,
      embeddingVersion: EMBEDDING_VERSION,
    })),
    transcriptsByNoteId: Object.fromEntries(
      [0, 1, 2, 3].map((noteId) => [noteId, [{ speaker: "speaker_1", speakerLocked: true }]])
    ),
  });
  assert.deepEqual(
    core.map((row) => row.provenance),
    ["legacy_user", "legacy_user", "legacy_user", "legacy_auto"]
  );

  const self = planLegacySamples({
    rows: [
      {
        personId: "me",
        noteId: 5,
        speakerId: "speaker_1",
        displayName: "You",
        embedding: ones(),
        embeddingVersion: EMBEDDING_VERSION,
      },
    ],
  });
  assert.deepEqual(self, []);
});

test("suggestion-only voices can block a confirm and cannot win one", () => {
  const trusted = {
    personId: "ada",
    contactEmails: [],
    samples: [sample({ id: "ada", personId: "ada", embedding: ones(), provenance: "user_voice" })],
  };
  const suggestion = {
    personId: "bee",
    contactEmails: [],
    samples: [
      sample({ id: "bee", personId: "bee", embedding: almost(), provenance: "legacy_auto" }),
    ],
  };
  const blocked = matchVoice({ embedding: ones(), people: [trusted, suggestion] });
  assert.equal(blocked.decision, "offer");
  assert.equal(blocked.personId, "ada");
  assert.equal(blocked.blockedBySuggestionOnly, true);

  const onlySuggestion = matchVoice({ embedding: ones(), people: [suggestion] });
  assert.equal(onlySuggestion.decision, "offer");
  assert.equal(onlySuggestion.suggestionOnly, true);
  assert.notEqual(onlySuggestion.decision, "confirm");
});

test("a same-contact match is offered until a measured lead exists", () => {
  const ada = {
    personId: "ada",
    contactEmails: ["family@example.com"],
    samples: [sample({ id: "ada", personId: "ada", embedding: ones() })],
  };
  const bee = {
    personId: "bee",
    contactEmails: ["family@example.com"],
    samples: [sample({ id: "bee", personId: "bee", evidenceKey: "e2", embedding: zeros() })],
  };
  const match = matchVoice({ embedding: ones(), people: [ada, bee] });
  assert.equal(match.sameContact, true);
  assert.equal(match.decision, "offer");
});

test("a negative sample vetoes that person and does not move anyone else's voice", () => {
  const ada = {
    personId: "ada",
    samples: [
      sample({ id: "pos", personId: "ada", embedding: axis(0), provenance: "user_voice" }),
      sample({
        id: "neg",
        personId: "ada",
        embedding: ones(),
        provenance: "user_rejected",
        polarity: "negative",
      }),
    ],
  };
  assert.equal(matchVoice({ embedding: ones(), people: [ada] }).decision, "none");
  const bee = {
    personId: "bee",
    samples: [sample({ id: "bee", personId: "bee", evidenceKey: "e2", embedding: ones() })],
  };
  const match = matchVoice({ embedding: ones(), people: [ada, bee] });
  assert.equal(match.personId, "bee");
  assert.equal(match.decision, "confirm");
});

test("confirm stays inside the invite, and a room-only link cannot confirm", () => {
  const ada = {
    personId: "ada",
    samples: [sample({ id: "ada", personId: "ada", embedding: ones() })],
  };
  const stranger = {
    personId: "stranger",
    samples: [sample({ id: "stranger", personId: "stranger", embedding: ones() })],
  };
  const scoped = matchVoice({
    embedding: ones(),
    people: [ada, stranger],
    preferredPersonIds: { strong: ["ada"], weak: [], scoped: true },
  });
  assert.equal(scoped.personId, "ada");
  assert.equal(scoped.decision, "confirm");
  const weak = matchVoice({
    embedding: ones(),
    people: [ada],
    preferredPersonIds: { strong: [], weak: ["ada"], scoped: true },
  });
  assert.equal(weak.decision, "offer");
  const emptyInvite = matchVoice({
    embedding: ones(),
    people: [ada],
    preferredPersonIds: { strong: [], weak: [], scoped: true },
  });
  assert.equal(emptyInvite.decision, "none");
});

test("the match gate keeps legacy centroids until seeding reports done", () => {
  const legacy = { profile: { id: 7, display_name: "Ada" }, confirmed: true };
  const recognized = recognizeVoice({
    ledgerEnabled: false,
    embedding: ones(),
    people: [],
    legacyMatch: () => legacy,
  });
  assert.equal(recognized.source, "legacy");
  assert.equal(recognized.legacy, legacy);
  const ledger = recognizeVoice({
    ledgerEnabled: true,
    embedding: ones(),
    people: [
      {
        personId: "ada",
        samples: [
          sample({ id: "ada", personId: "ada", embedding: ones(), provenance: "legacy_user" }),
        ],
      },
    ],
  });
  assert.equal(ledger.source, "ledger");
  assert.equal(ledger.match.decision, "confirm");
  assert.equal(ledger.match.personId, "ada");
});

test("the recorder mic is not a remote person, and a sole account owns legacy rows", () => {
  assert.equal(isRemoteEnrollment({ source: "mic" }), false);
  assert.equal(isRemoteEnrollment({ source: "mic", recorder: false }), true);
  assert.equal(isRemoteEnrollment({ source: "system" }), true);
  assert.equal(isRecorderSelf({ displayName: "You" }), true);
  assert.equal(isRecorderSelf({ speakerId: "you" }), true);
  assert.equal(legacyOwnerAccount(["only"]), "only");
  assert.equal(legacyOwnerAccount(["only", "only"]), "only");
  assert.equal(legacyOwnerAccount(["a", "b"]), null);
  assert.equal(legacyOwnerAccount([]), null);
});

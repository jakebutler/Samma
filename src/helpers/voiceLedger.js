// Voice sample ledger (#76) and legacy provenance (#80). Pure: no Electron, no SQLite.
// A person's prototype is the weighted mean of samples still live in the current
// embedding version. Retiring a sample is how a correction unlearns. Nothing here
// pushes another person's voice away.

const { EMBEDDING_VERSION } = require("../constants/speakerDetection.json");
const {
  VOICE_MATCH_SIMILARITY,
  PROFILE_MATCH_LEAD,
  PROFILE_SUGGESTION_SIMILARITY,
} = require("./diarizationPolicy");
const { COHERENT_CORE_MIN_SIM, gateSameContact } = require("./speakerIdentityThresholds");

const CORRECTION_UNDO_MS = 10 * 60 * 1000;
const FULL_SAMPLE_WEIGHT = 1;
const REDUCED_SAMPLE_WEIGHT = 0.5;

const USER_SOURCES = new Set(["user_voice", "user_lines"]);
const REFUSED_SOURCES = new Set([
  "auto_match",
  "sweep_auto_move",
  "sweep_offer_accepted",
  "retroactive_mapping",
]);
const PROVISIONAL_PROVENANCE = new Set([
  "auto_invite",
  "live_centroid",
  "legacy_auto",
  "legacy_centroid",
]);
const COUNTING_PROVENANCE = new Set(["user_voice", "user_lines", "legacy_user"]);

function cosineSimilarity(a, b) {
  if (!a || !b || a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

function copyEmbedding(embedding) {
  if (embedding instanceof Float32Array) return new Float32Array(embedding);
  if (ArrayBuffer.isView(embedding)) {
    const view = new Float32Array(
      embedding.buffer,
      embedding.byteOffset,
      Math.floor(embedding.byteLength / 4)
    );
    return new Float32Array(view);
  }
  if (Array.isArray(embedding)) return Float32Array.from(embedding);
  return null;
}

function embeddingToBuffer(embedding) {
  const values = copyEmbedding(embedding);
  if (!values || values.length === 0) return null;
  return Buffer.from(values.buffer, values.byteOffset, values.byteLength);
}

function embeddingFromBuffer(buffer) {
  if (!buffer || buffer.length < 4) return new Float32Array();
  const copy = Buffer.from(buffer);
  return new Float32Array(copy.buffer, copy.byteOffset, copy.byteLength / 4);
}

// Samples that count on their own come only from an explicit user correction.
function canTrain(source) {
  return USER_SOURCES.has(source);
}

function trainRefusal(source) {
  if (REFUSED_SOURCES.has(source) || !canTrain(source)) return "not_user";
  return null;
}

// The recorder's own mic is not a remote person. In-person others pass recorder: false.
function isRemoteEnrollment({ source, recorder } = {}) {
  if (recorder === true) return false;
  if (source === "mic" && recorder !== false) return false;
  return true;
}

function isRecorderSelf({ displayName, speakerId } = {}) {
  if (speakerId != null && String(speakerId).toLowerCase() === "you") return true;
  return typeof displayName === "string" && displayName.trim().toLowerCase() === "you";
}

function isLive(sample) {
  return Boolean(sample) && sample.retiredAt == null;
}

function isNegative(sample) {
  return sample?.polarity === "negative" || sample?.provenance === "user_rejected";
}

function countsTowardPrototype(sample, version = EMBEDDING_VERSION) {
  if (!isLive(sample) || isNegative(sample)) return false;
  if (sample.embeddingVersion !== version) return false;
  if (COUNTING_PROVENANCE.has(sample.provenance)) return true;
  return PROVISIONAL_PROVENANCE.has(sample.provenance) && sample.corroborated === true;
}

function isSuggestionOnly(sample, version = EMBEDDING_VERSION) {
  if (!isLive(sample) || isNegative(sample)) return false;
  if (sample.embeddingVersion !== version) return false;
  if (countsTowardPrototype(sample, version)) return false;
  return PROVISIONAL_PROVENANCE.has(sample.provenance);
}

function sampleWeight(sample, version = EMBEDDING_VERSION) {
  if (!countsTowardPrototype(sample, version)) return 0;
  if (sample.provenance === "user_voice" || sample.provenance === "user_lines") {
    return FULL_SAMPLE_WEIGHT;
  }
  return REDUCED_SAMPLE_WEIGHT;
}

function meanOf(samples, version, include, weightOf) {
  const live = samples
    .filter((sample) => include(sample, version))
    .slice()
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  if (live.length === 0) return null;
  const dim = live[0].embedding?.length || 0;
  if (!dim) return null;
  const acc = new Float64Array(dim);
  let weightSum = 0;
  for (const sample of live) {
    const weight = weightOf(sample, version);
    if (!(weight > 0) || sample.embedding.length !== dim) continue;
    weightSum += weight;
    for (let i = 0; i < dim; i++) acc[i] += weight * sample.embedding[i];
  }
  if (!(weightSum > 0)) return null;
  const out = new Float32Array(dim);
  for (let i = 0; i < dim; i++) out[i] = acc[i] / weightSum;
  return out;
}

// Order-invariant: samples are summed in id order.
function prototype(samples, version = EMBEDDING_VERSION) {
  return meanOf(samples || [], version, countsTowardPrototype, sampleWeight);
}

function suggestionPrototype(samples, version = EMBEDDING_VERSION) {
  return meanOf(samples || [], version, isSuggestionOnly, () => 1);
}

function planCorrection({
  samples = [],
  evidenceKeys = [],
  winnerPersonId,
  loserPersonId = null,
  additions = [],
  veto = false,
  source,
} = {}) {
  const refusal = trainRefusal(source);
  if (refusal) return { refused: true, reason: refusal };
  if (!winnerPersonId) return { refused: true, reason: "no_person" };
  const keys = new Set(evidenceKeys.filter(Boolean));
  for (const addition of additions) {
    if (addition?.evidenceKey) keys.add(addition.evidenceKey);
  }
  // A voice correction replaces every listed key, including a cluster key that
  // has no new row of its own. A name-only correction lists keys and adds no
  // embedding, so the winner's samples on those keys stay.
  const replacesVoice = additions.some((addition) => {
    const embedding = copyEmbedding(addition?.embedding);
    return embedding && embedding.length > 0;
  });
  const retireIds = [];
  const retired = [];
  for (const sample of samples) {
    if (!isLive(sample) || isNegative(sample) || !keys.has(sample.evidenceKey)) continue;
    const replacing =
      replacesVoice &&
      additions.some(
        (addition) =>
          addition.evidenceKey === sample.evidenceKey && copyEmbedding(addition?.embedding)?.length
      );
    if (sample.personId !== winnerPersonId) {
      if (!loserPersonId || sample.personId === loserPersonId) {
        retireIds.push(sample.id);
        retired.push(sample);
      }
    } else if (replacing || replacesVoice) {
      retireIds.push(sample.id);
      retired.push(sample);
    }
  }
  const negatives = [];
  if (veto) {
    for (const sample of retired) {
      if (sample.personId === winnerPersonId) continue;
      negatives.push({
        personId: sample.personId,
        evidenceKey: sample.evidenceKey,
        evidenceId: sample.evidenceId ?? null,
        noteId: sample.noteId ?? null,
        speakerId: sample.speakerId ?? null,
        embedding: sample.embedding,
        embeddingVersion: sample.embeddingVersion,
        provenance: "user_rejected",
        polarity: "negative",
        corroborated: false,
        source: sample.source ?? null,
      });
    }
  }
  return { refused: false, retireIds, additions, negatives, winnerPersonId };
}

function applyCorrection(samples, plan, { now, correctionId, id } = {}) {
  if (!plan || plan.refused) {
    return { samples, correction: null, refused: true, reason: plan?.reason || "refused" };
  }
  const stamp = now ?? 0;
  const retire = new Set(plan.retireIds || []);
  const next = (samples || []).map((sample) =>
    retire.has(sample.id)
      ? { ...sample, retiredAt: stamp, retiredByCorrectionId: correctionId }
      : sample
  );
  const addedIds = [];
  const push = (spec, polarity) => {
    const embedding = copyEmbedding(spec.embedding);
    if (!embedding || embedding.length === 0) return;
    const row = {
      id: id(),
      personId: spec.personId,
      evidenceId: spec.evidenceId ?? null,
      evidenceKey: spec.evidenceKey,
      noteId: spec.noteId ?? null,
      speakerId: spec.speakerId ?? null,
      embedding,
      embeddingVersion: spec.embeddingVersion,
      provenance: polarity === "negative" ? "user_rejected" : spec.provenance,
      polarity,
      corroborated: spec.corroborated === true,
      lockKind: spec.lockKind ?? null,
      source: spec.source ?? null,
      retiredAt: null,
      correctionId,
      retiredByCorrectionId: null,
      createdAt: stamp,
    };
    addedIds.push(row.id);
    next.push(row);
  };
  for (const spec of plan.additions || [])
    push({ ...spec, personId: spec.personId || plan.winnerPersonId }, "positive");
  for (const spec of plan.negatives || []) push(spec, "negative");
  return {
    samples: next,
    refused: false,
    correction: {
      id: correctionId,
      createdAt: stamp,
      expiresAt: stamp + CORRECTION_UNDO_MS,
      undoneAt: null,
      retiredIds: [...(plan.retireIds || [])],
      addedIds,
      winnerPersonId: plan.winnerPersonId || null,
    },
  };
}

function undoCorrection(samples, correction, now) {
  if (!correction) return { samples, undone: false, reason: "missing" };
  if (correction.undoneAt != null) return { samples, undone: false, reason: "already_undone" };
  if (now >= correction.expiresAt) return { samples, undone: false, reason: "expired" };
  const retired = new Set(correction.retiredIds || []);
  const added = new Set(correction.addedIds || []);
  const next = (samples || []).map((sample) => {
    if (added.has(sample.id)) {
      return { ...sample, retiredAt: now, retiredByCorrectionId: correction.id };
    }
    if (retired.has(sample.id)) {
      return { ...sample, retiredAt: null, retiredByCorrectionId: null };
    }
    return sample;
  });
  return {
    samples: next,
    undone: true,
    correction: { ...correction, undoneAt: now },
  };
}

const CORROBORATING_ACTIONS = new Set(["accept_label", "correction", "user_correction"]);

function corroborationAllowed(action) {
  return CORROBORATING_ACTIONS.has(action);
}

function agreesWithEvidence(sample, evidenceEmbeddings) {
  const evidence = (evidenceEmbeddings || [])
    .map((vector) => copyEmbedding(vector))
    .filter((vector) => vector && vector.length > 0);
  if (evidence.length === 0) return false;
  return evidence.some(
    (vector) => cosineSimilarity(sample.embedding, vector) >= COHERENT_CORE_MIN_SIM
  );
}

// Accepting a label covers that note. A correction corroborates a provisional
// sample only when its embedding agrees with the corrected evidence.
function applyCorroboration(samples, { action, personId, noteId, evidenceEmbeddings } = {}) {
  if (!corroborationAllowed(action) || !personId) return samples || [];
  return (samples || []).map((sample) => {
    if (sample.personId !== personId || sample.corroborated || !isLive(sample)) return sample;
    if (!PROVISIONAL_PROVENANCE.has(sample.provenance)) return sample;
    if (action === "accept_label") {
      if (noteId != null && sample.noteId !== noteId) return sample;
      return { ...sample, corroborated: true };
    }
    if (!agreesWithEvidence(sample, evidenceEmbeddings)) return sample;
    return { ...sample, corroborated: true };
  });
}

function normalizeEmail(email) {
  if (typeof email !== "string") return "";
  const trimmed = email.trim().toLowerCase();
  return trimmed.includes("@") ? trimmed : "";
}

function sharesContact(left, right) {
  if (!left?.length || !right?.length) return false;
  const set = new Set(left);
  return right.some((email) => set.has(email));
}

function scopePeople(people, preferred) {
  const list = people || [];
  if (!preferred || preferred.scoped === false) {
    return list.map((person) => ({ ...person, confirmAllowed: person.confirmAllowed !== false }));
  }
  const strong = new Set(preferred.strong || (Array.isArray(preferred) ? preferred : []));
  const weak = new Set(preferred.weak || []);
  if (strong.size === 0 && weak.size === 0) {
    return preferred.scoped ? [] : list.map((person) => ({ ...person, confirmAllowed: true }));
  }
  return list
    .filter((person) => strong.has(person.personId) || weak.has(person.personId))
    .map((person) => ({ ...person, confirmAllowed: strong.has(person.personId) }));
}

function isVetoed(embedding, samples, version, similarity) {
  for (const sample of samples || []) {
    if (!isLive(sample) || !isNegative(sample)) continue;
    if (sample.embeddingVersion !== version) continue;
    if (similarity(embedding, sample.embedding) >= VOICE_MATCH_SIMILARITY) return true;
  }
  return false;
}

function emptyMatch() {
  return {
    decision: "none",
    personId: null,
    score: 0,
    runnerUpPersonId: null,
    runnerUpScore: 0,
    blockedBySuggestionOnly: false,
    sameContact: false,
    suggestionOnly: false,
  };
}

function matchVoice({
  embedding,
  embeddingVersion = EMBEDDING_VERSION,
  people = [],
  preferredPersonIds = null,
  similarity = cosineSimilarity,
} = {}) {
  const query = copyEmbedding(embedding);
  if (!query || query.length === 0) return emptyMatch();
  const ranked = [];
  for (const person of scopePeople(people, preferredPersonIds)) {
    const samples = person.samples || [];
    const trusted = prototype(samples, embeddingVersion);
    const suggestion = suggestionPrototype(samples, embeddingVersion);
    const proto = trusted || suggestion;
    if (!proto) continue;
    ranked.push({
      personId: person.personId,
      score: similarity(query, proto),
      suggestionOnly: !trusted,
      vetoed: isVetoed(query, samples, embeddingVersion, similarity),
      confirmAllowed: person.confirmAllowed !== false,
      contactEmails: (person.contactEmails || []).map(normalizeEmail).filter(Boolean),
    });
  }
  ranked.sort((a, b) => b.score - a.score || (a.personId < b.personId ? -1 : 1));
  const winner = ranked.find((row) => !row.vetoed) || null;
  if (!winner || winner.score <= PROFILE_SUGGESTION_SIMILARITY) return emptyMatch();
  const runnerUp = ranked.find((row) => row.personId !== winner.personId) || null;
  const runnerUpScore = runnerUp ? runnerUp.score : 0;
  const lead = winner.score - runnerUpScore;
  const sameContact = ranked.some(
    (row) =>
      row.personId !== winner.personId && sharesContact(winner.contactEmails, row.contactEmails)
  );
  const blockedBySuggestionOnly = Boolean(
    !winner.suggestionOnly && runnerUp?.suggestionOnly && lead < PROFILE_MATCH_LEAD
  );
  const clearsBar = winner.score > VOICE_MATCH_SIMILARITY && lead >= PROFILE_MATCH_LEAD;
  const sameContactDecision = sameContact ? gateSameContact(lead) : "confirm";
  const decision =
    !winner.suggestionOnly &&
    winner.confirmAllowed &&
    clearsBar &&
    !blockedBySuggestionOnly &&
    sameContactDecision === "confirm"
      ? "confirm"
      : "offer";
  return {
    decision,
    personId: winner.personId,
    score: winner.score,
    runnerUpPersonId: runnerUp?.personId ?? null,
    runnerUpScore,
    blockedBySuggestionOnly,
    sameContact,
    suggestionOnly: winner.suggestionOnly,
  };
}

// Until seeding reports done, recognition stays on legacy centroids.
function recognizeVoice({
  ledgerEnabled,
  embedding,
  people,
  preferredPersonIds,
  legacyMatch,
} = {}) {
  if (!ledgerEnabled) {
    return {
      source: "legacy",
      legacy: typeof legacyMatch === "function" ? legacyMatch() : null,
    };
  }
  return {
    source: "ledger",
    match: matchVoice({ embedding, people, preferredPersonIds }),
  };
}

// Whole-voice lock → user-label. A subset of edited lines → user-line.
// No transcript, or no lines for the speaker, is no lock evidence.
function classifyLegacyLock(segments, speakerId) {
  if (!Array.isArray(segments)) return null;
  const lines = segments.filter(
    (segment) => segment && String(segment.speaker) === String(speakerId)
  );
  if (lines.length === 0) return null;
  const locked = lines.filter(
    (segment) => segment.speakerLocked || segment.speakerLockSource === "user"
  );
  const edited = lines.filter((segment) => segment.speakerNameFromUser);
  if (locked.length === lines.length) return "user-label";
  if (
    (edited.length > 0 && edited.length < lines.length) ||
    (locked.length > 0 && locked.length < lines.length)
  ) {
    return "user-line";
  }
  if (locked.length === 0 && edited.length === 0) return null;
  return "user-label";
}

// Indexes into `vectors` that form a strict majority and all agree with each
// other. One disagreeing pair does not throw the rest out. No majority → empty.
function majorityCore(vectors, minSim = COHERENT_CORE_MIN_SIM, similarity = cosineSimilarity) {
  const usable = [];
  (vectors || []).forEach((vector, index) => {
    if (vector && vector.length > 0) usable.push({ vector, index });
  });
  const count = usable.length;
  if (count === 0) return new Set();
  if (count === 1) return new Set([usable[0].index]);
  const sim = usable.map(() => new Float64Array(count));
  for (let i = 0; i < count; i++) {
    sim[i][i] = 1;
    for (let j = i + 1; j < count; j++) {
      const value = similarity(usable[i].vector, usable[j].vector);
      sim[i][j] = value;
      sim[j][i] = value;
    }
  }
  let best = [0];
  for (let seed = 0; seed < count; seed++) {
    const members = [seed];
    const candidates = [];
    for (let other = 0; other < count; other++) {
      if (other !== seed && sim[seed][other] >= minSim) candidates.push(other);
    }
    candidates.sort((a, b) => sim[seed][b] - sim[seed][a] || a - b);
    for (const candidate of candidates) {
      if (members.every((member) => sim[member][candidate] >= minSim)) members.push(candidate);
    }
    if (members.length > best.length) best = members;
  }
  if (best.length * 2 <= count) return new Set();
  return new Set(best.map((offset) => usable[offset].index));
}

// Sole recorded account, otherwise unattributed. Never picks one of several.
function legacyOwnerAccount(accountIds) {
  const unique = [...new Set((accountIds || []).filter((id) => typeof id === "string" && id))];
  return unique.length === 1 ? unique[0] : null;
}

// One sample per note embedding. Not the profile centroid. Samples outside a
// strict majority that agrees with itself stay legacy_auto, and so does a
// locked voice with no lock evidence. One disagreeing embedding does not
// demote the core.
function planLegacySamples({
  rows = [],
  transcriptsByNoteId = {},
  embeddingVersion = EMBEDDING_VERSION,
  similarity = cosineSimilarity,
} = {}) {
  const groups = new Map();
  for (const row of rows) {
    if (
      !row?.personId ||
      isRecorderSelf({ displayName: row.displayName, speakerId: row.speakerId })
    ) {
      continue;
    }
    const embedding = copyEmbedding(row.embedding);
    if (!embedding || embedding.length === 0) continue;
    const key = String(row.personId);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ ...row, embedding });
  }
  const samples = [];
  for (const [personId, group] of groups) {
    const currentSlots = [];
    group.forEach((row, index) => {
      if (row.embeddingVersion === embeddingVersion) currentSlots.push(index);
    });
    const coreOffsets = majorityCore(
      currentSlots.map((index) => group[index].embedding),
      COHERENT_CORE_MIN_SIM,
      similarity
    );
    const coreIndexes = new Set([...coreOffsets].map((offset) => currentSlots[offset]));
    const currentDisagrees = currentSlots.length > 0 && coreIndexes.size === 0;
    group.forEach((row, index) => {
      const segments = transcriptsByNoteId?.[row.noteId];
      const lockKind = classifyLegacyLock(segments, row.speakerId);
      const userLocked = lockKind === "user-label" || lockKind === "user-line";
      const outlier = row.embeddingVersion === embeddingVersion && !coreIndexes.has(index);
      samples.push({
        personId,
        evidenceId: null,
        evidenceKey: `cluster:${row.noteId}:${row.speakerId}`,
        noteId: row.noteId,
        speakerId: String(row.speakerId),
        embedding: row.embedding,
        embeddingVersion: row.embeddingVersion ?? null,
        provenance: outlier || currentDisagrees || !userLocked ? "legacy_auto" : "legacy_user",
        polarity: "positive",
        corroborated: false,
        lockKind,
        source: null,
      });
    });
  }
  return samples;
}

module.exports = {
  CORRECTION_UNDO_MS,
  FULL_SAMPLE_WEIGHT,
  REDUCED_SAMPLE_WEIGHT,
  EMBEDDING_VERSION,
  cosineSimilarity,
  copyEmbedding,
  embeddingToBuffer,
  embeddingFromBuffer,
  canTrain,
  trainRefusal,
  isRemoteEnrollment,
  isRecorderSelf,
  countsTowardPrototype,
  isSuggestionOnly,
  sampleWeight,
  prototype,
  suggestionPrototype,
  planCorrection,
  applyCorrection,
  undoCorrection,
  corroborationAllowed,
  applyCorroboration,
  matchVoice,
  recognizeVoice,
  classifyLegacyLock,
  legacyOwnerAccount,
  planLegacySamples,
};

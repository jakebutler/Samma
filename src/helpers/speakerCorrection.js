// One correction command's planner (#79). Pure: no Electron, no SQLite, no
// ledger writes. The executor applies the returned transcript and, separately,
// the ledger plan. The sweep planner is not called from here and is not given
// a write handle.

const { EMBEDDING_VERSION } = require("../constants/speakerDetection.json");
const { cosineSimilarity: cosine, copyEmbedding } = require("./voiceLedger");
const { COHERENT_CORE_MIN_SIM: CORE_SIM } = require("./speakerIdentityThresholds");

const SPEAKER_FIELDS = [
  "speaker",
  "speakerName",
  "personId",
  "speakerLocked",
  "speakerLockSource",
  "speakerLockKind",
  "speakerStatus",
  "speakerIsPlaceholder",
  "speakerNameFromUser",
];

const OVERLAP_FRACTION = 0.5;

function snapshotLine(segment) {
  const snap = { id: segment.id };
  for (const field of SPEAKER_FIELDS) {
    if (segment[field] !== undefined) snap[field] = segment[field];
  }
  return snap;
}

function lineBounds(segment) {
  if (segment.startMs == null || segment.endMs == null) return null;
  const startMs = Number(segment.startMs);
  const endMs = Number(segment.endMs);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return null;
  return { startMs, endMs };
}

function overlapsLine(evidence, bounds) {
  const start = Number(evidence.startMs);
  const end = Number(evidence.endMs);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return false;
  const overlap = Math.min(bounds.endMs, end) - Math.max(bounds.startMs, start);
  return overlap >= OVERLAP_FRACTION * (bounds.endMs - bounds.startMs);
}

function medianEmbedding(vectors) {
  const usable = (vectors || [])
    .map((vector) => copyEmbedding(vector))
    .filter((vector) => vector && vector.length > 0);
  if (usable.length === 0) return null;
  const dim = usable[0].length;
  const out = new Float32Array(dim);
  for (let axis = 0; axis < dim; axis += 1) {
    const column = usable.map((vector) => vector[axis]).sort((a, b) => a - b);
    const mid = Math.floor(column.length / 2);
    out[axis] = column.length % 2 === 1 ? column[mid] : (column[mid - 1] + column[mid]) / 2;
  }
  return out;
}

function selectedSegments(segments, { intent, speakerId, segmentIds }) {
  const ids = new Set((segmentIds || []).filter(Boolean));
  if (intent === "reassign" && ids.size > 0) {
    return segments.filter((segment) => ids.has(segment.id));
  }
  if (!speakerId) return [];
  return segments.filter((segment) => segment && String(segment.speaker) === String(speakerId));
}

/**
 * @returns {{
 *   segments: object[],
 *   lockKind: "user-label" | "user-line" | null,
 *   scope: "voice" | "lines",
 *   voiceLearned: boolean,
 *   correctedEmbedding: Float32Array | null,
 *   ledger: object | null,
 *   transcriptBefore: object[],
 *   sweepLines: object[],
 * }}
 */
function planSpeakerCorrection({
  segments = [],
  evidence = [],
  intent = "rename",
  speakerId = null,
  segmentIds = null,
  personId = null,
  displayName = null,
  loserPersonId = null,
  noteId = null,
  clusterEmbeddings = {},
} = {}) {
  const lines = Array.isArray(segments) ? segments.map((segment) => ({ ...segment })) : [];
  const chosen = selectedSegments(lines, { intent, speakerId, segmentIds });
  const chosenIds = new Set(chosen.map((segment) => segment.id));
  // Rename remaps the whole voice and leaves a user-label lock, which a later
  // line fix may still sweep. "This is someone else" locks only the selected
  // lines as user-line, and the sweep must not move those.
  const scope = intent === "reassign" ? "lines" : "voice";
  const lockKind = chosen.length === 0 ? null : scope === "lines" ? "user-line" : "user-label";
  const transcriptBefore = chosen.map(snapshotLine);

  const boundsById = new Map();
  for (const segment of chosen) {
    const bounds = lineBounds(segment);
    if (bounds) boundsById.set(segment.id, bounds);
  }
  const speakers = new Set(
    chosen
      .map((segment) => (segment.speaker != null ? String(segment.speaker) : null))
      .filter(Boolean)
  );
  if (speakerId) speakers.add(String(speakerId));

  const overlapping = [];
  const clusterMatched = [];
  for (const row of evidence || []) {
    if (!row?.id) continue;
    const clusterId = row.clusterId != null ? String(row.clusterId) : "";
    if (clusterId && speakers.has(clusterId)) clusterMatched.push(row);
    const hitsSelection = [...boundsById.values()].some((bounds) => overlapsLine(row, bounds));
    if (hitsSelection) overlapping.push(row);
  }

  const median = medianEmbedding(overlapping.map((row) => row.embedding));
  const core = [];
  const nameOnly = [];
  for (const row of overlapping) {
    const embedding = copyEmbedding(row.embedding);
    if (!median || !embedding || cosine(embedding, median) < CORE_SIM) nameOnly.push(row);
    else core.push({ ...row, embedding });
  }

  const unlearnIds = [];
  const seenKeys = new Set();
  const pushKey = (key) => {
    if (!key || seenKeys.has(key)) return;
    seenKeys.add(key);
    unlearnIds.push(key);
  };
  for (const row of [...core, ...nameOnly]) pushKey(row.id);
  if (overlapping.length === 0) {
    for (const row of clusterMatched) pushKey(row.id);
  }
  if (scope === "voice" && noteId != null && speakerId) {
    pushKey(`cluster:${noteId}:${speakerId}`);
  }

  const source = scope === "lines" ? "user_lines" : "user_voice";
  const additions = core.map((row) => ({
    evidenceKey: row.id,
    evidenceId: row.id,
    noteId: row.noteId ?? noteId,
    speakerId: row.clusterId != null ? String(row.clusterId) : speakerId,
    embedding: row.embedding,
    embeddingVersion: row.embeddingVersion ?? EMBEDDING_VERSION,
    provenance: source,
    source: row.source ?? null,
    personId,
    lockKind,
    recorder: false,
  }));

  const voiceLearned = additions.length > 0;
  const ledger =
    personId && (additions.length > 0 || unlearnIds.length > 0)
      ? {
          source,
          winnerPersonId: personId,
          loserPersonId: loserPersonId && loserPersonId !== personId ? loserPersonId : null,
          evidenceKeys: unlearnIds,
          additions,
          veto: Boolean(loserPersonId && loserPersonId !== personId),
        }
      : null;

  for (const segment of lines) {
    if (!chosenIds.has(segment.id)) continue;
    segment.speakerName = displayName || segment.speakerName;
    if (personId) segment.personId = personId;
    segment.speakerLocked = true;
    segment.speakerLockSource = "user";
    segment.speakerLockKind = lockKind;
    segment.speakerStatus = "locked";
    segment.speakerIsPlaceholder = false;
    segment.speakerNameFromUser = true;
    segment.suggestedName = undefined;
    segment.suggestedProfileId = undefined;
  }

  const sweepLines = [];
  if (scope === "lines" && median) {
    for (const segment of lines) {
      if (chosenIds.has(segment.id) || !segment.id) continue;
      const clusterId = segment.speaker != null ? String(segment.speaker) : "";
      const lineEvidence = (evidence || []).filter((row) => {
        const bounds = lineBounds(segment);
        return bounds && overlapsLine(row, bounds);
      });
      const embedding =
        medianEmbedding(lineEvidence.map((row) => row.embedding)) ||
        copyEmbedding(clusterEmbeddings[clusterId]);
      const currentEmbedding = copyEmbedding(clusterEmbeddings[clusterId]);
      if (!embedding) continue;
      sweepLines.push({
        segmentId: segment.id,
        lockKind: segment.speakerLockKind || null,
        embedding,
        currentEmbedding,
      });
    }
  }

  return {
    segments: lines,
    lockKind,
    scope,
    voiceLearned,
    correctedEmbedding: median,
    ledger,
    transcriptBefore,
    sweepLines,
    nameOnlyEvidenceIds: nameOnly.map((row) => row.id),
  };
}

module.exports = {
  OVERLAP_FRACTION,
  SPEAKER_FIELDS,
  planSpeakerCorrection,
  medianEmbedding,
  snapshotLine,
};

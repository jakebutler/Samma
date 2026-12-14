// Device-local per-segment voice embeddings (#75). Capture runs while the
// audio still exists and before any speaker-cap fold, so a folded cluster is
// not stored as one blended person. Live training and live_centroid
// provenance belong to the sample ledger (#76); this module only stores the
// embeddings that ledger will read.
const { randomUUID } = require("crypto");
const { EMBEDDING_VERSION } = require("../constants/speakerDetection.json");

const LINE_EVIDENCE_MIN_OVERLAP = 0.5;
// An embedding is a few hundred floats. Anything larger is not an embedding,
// and this table never stores audio.
const MAX_EMBEDDING_BYTES = 4096;
const MAX_SEGMENT_MS = 24 * 60 * 60 * 1000;
const STASH_TTL_MS = 15 * 60 * 1000;
const EVIDENCE_SOURCES = new Set(["mic", "system", "upload"]);
// Same cutoff _startOrSkipDiarization uses to tell epoch milliseconds from
// seconds-from-start. An upload has no wall clock, so its anchor stays null.
const EPOCH_MS_MIN = 1e9;

const pendingByRequest = new Map();

function overlapFraction(line, evidence) {
  const start = Number(line?.startMs);
  const end = Number(line?.endMs);
  const duration = end - start;
  if (!(duration > 0)) return 0;
  const overlap =
    Math.min(end, Number(evidence?.endMs)) - Math.max(start, Number(evidence?.startMs));
  if (!(overlap > 0)) return 0;
  return overlap / duration;
}

// Evidence whose overlap is at least half the line. Both intervals share one
// clock; callers convert epoch timestamps onto the capture clock first.
function evidenceForLine(line, evidenceRows, minOverlap = LINE_EVIDENCE_MIN_OVERLAP) {
  if (!Array.isArray(evidenceRows)) return [];
  return evidenceRows.filter((row) => overlapFraction(line, row) >= minOverlap);
}

function embeddingBuffer(embedding) {
  if (Buffer.isBuffer(embedding)) return embedding;
  if (embedding instanceof Float32Array) {
    return Buffer.from(embedding.buffer, embedding.byteOffset, embedding.byteLength);
  }
  if (
    Array.isArray(embedding) &&
    embedding.length > 0 &&
    embedding.every((n) => typeof n === "number")
  ) {
    return Buffer.from(Float32Array.from(embedding).buffer);
  }
  return null;
}

function validId(id) {
  return typeof id === "string" && /^[A-Za-z0-9-]{1,64}$/.test(id);
}

function evidenceSource(source) {
  return EVIDENCE_SOURCES.has(source) ? source : "upload";
}

function evidenceAnchorMs(anchorMs) {
  const n = Number(anchorMs);
  if (!Number.isFinite(n) || n < EPOCH_MS_MIN) return null;
  return Math.round(n);
}

// Audio-file seconds onto the meeting capture clock. elapsedMs adds the
// pauses the compact file left out, which is the same map transcript lines
// use. No clock (an upload, or a meeting that never built one) keeps the
// file offsets.
function onCaptureClock(segment, captureClock) {
  if (!captureClock || typeof captureClock.elapsedMs !== "function") return segment;
  const start = Number(segment?.start);
  const end = Number(segment?.end);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return segment;
  return {
    ...segment,
    start: captureClock.elapsedMs(start * 1000) / 1000,
    end: captureClock.elapsedMs(end * 1000, true) / 1000,
  };
}

// One row per embedded segment. The id is a client UUID minted for that
// segment; the cluster id is stored beside it and is not part of the key.
function recordsFromSegmentEmbeddings({
  noteId,
  sessionId,
  segments,
  embeddingVersion = EMBEDDING_VERSION,
  idFor = randomUUID,
  anchorMs = null,
  source = "upload",
}) {
  if (!Array.isArray(segments)) return [];
  const anchor = evidenceAnchorMs(anchorMs);
  const rowSource = evidenceSource(source);
  const records = [];
  for (const segment of segments) {
    const embedding = embeddingBuffer(segment?.embedding);
    if (!embedding || embedding.length === 0 || embedding.length > MAX_EMBEDDING_BYTES) continue;
    if (embedding.length % 4 !== 0) continue;
    const startMs = Math.round(Number(segment.start) * 1000);
    const endMs = Math.round(Number(segment.end) * 1000);
    if (!Number.isInteger(startMs) || !Number.isInteger(endMs)) continue;
    if (startMs < 0 || endMs <= startMs || endMs - startMs > MAX_SEGMENT_MS) continue;
    const clusterId = segment.speaker == null ? "" : String(segment.speaker);
    if (!clusterId || clusterId.length > 200) continue;
    const id = validId(segment.id) ? segment.id : idFor();
    if (!validId(id)) continue;
    records.push({
      id,
      noteId,
      sessionId: sessionId == null ? "" : String(sessionId).slice(0, 128),
      startMs,
      endMs,
      clusterId,
      embedding,
      embeddingVersion: Number.isInteger(embeddingVersion) ? embeddingVersion : EMBEDDING_VERSION,
      anchorMs: anchor,
      source: rowSource,
    });
  }
  return records;
}

// The segments extractClusterVoices returned, which are the pre-fold
// embeddings and already use the embed window as their start. A later fold
// of cluster labels does not rewrite these rows. A meeting capture clock
// maps those file offsets onto the timeline transcript lines use.
function captureRecordsFromVoices({
  noteId,
  sessionId,
  voices,
  idFor,
  anchorMs = null,
  source = "upload",
  captureClock = null,
}) {
  return recordsFromSegmentEmbeddings({
    noteId,
    sessionId,
    segments: (voices?.segments || []).map((segment) => onCaptureClock(segment, captureClock)),
    idFor,
    anchorMs: anchorMs ?? captureClock?.firstSampleAt,
    source,
  });
}

function shouldReadVoices(speakerEmbeddings) {
  if (typeof speakerEmbeddings?.isAvailable !== "function") return true;
  return speakerEmbeddings.isAvailable() === true;
}

// Stubs in tests expose only extractClusterCentroids. Production exposes
// extractClusterVoices, which keeps the per-segment embeddings the centroid
// path used to discard.
async function readClusterVoices(speakerEmbeddings, wavPath, segments, options) {
  if (typeof speakerEmbeddings.extractClusterVoices === "function") {
    return speakerEmbeddings.extractClusterVoices(wavPath, segments, options);
  }
  const centroids = await speakerEmbeddings.extractClusterCentroids(wavPath, segments, options);
  return { centroids: centroids instanceof Map ? centroids : new Map(), segments: [] };
}

function sweepStash(now = Date.now()) {
  for (const [requestId, pending] of pendingByRequest) {
    if (now - pending.createdAt > STASH_TTL_MS) pendingByRequest.delete(requestId);
  }
}

function stashUploadEvidence(requestId, segments) {
  if (typeof requestId !== "string" || !requestId.trim() || requestId.length > 128) return false;
  if (!Array.isArray(segments) || segments.length === 0) return false;
  sweepStash();
  pendingByRequest.set(requestId, {
    sessionId: requestId,
    segments,
    createdAt: Date.now(),
  });
  return true;
}

function dropStashedEvidence(requestId) {
  if (typeof requestId !== "string") return false;
  return pendingByRequest.delete(requestId);
}

// Moves a stash onto a note. The stash stays put when the write fails, so a
// retry can claim the same capture. An empty capture is dropped.
function claimStashedEvidence(db, requestId, noteId) {
  sweepStash();
  if (typeof requestId !== "string" || !pendingByRequest.has(requestId)) {
    return { claimed: false, count: 0 };
  }
  const pending = pendingByRequest.get(requestId);
  const records = recordsFromSegmentEmbeddings({
    noteId,
    sessionId: pending.sessionId,
    segments: pending.segments,
  });
  if (records.length === 0) {
    pendingByRequest.delete(requestId);
    return { claimed: true, count: 0 };
  }
  const saved = db.replaceVoiceEvidence(noteId, pending.sessionId, records);
  if (!saved?.success) return { claimed: false, count: 0, error: saved?.error };
  pendingByRequest.delete(requestId);
  return { claimed: true, count: records.length };
}

// Provider diarization has segments but no local embedding unless the speaker
// model is on this device. Without it there is no evidence.
async function evidenceSegmentsForProvider({ modelAvailable, segments, extract }) {
  if (modelAvailable !== true) return [];
  if (!Array.isArray(segments) || segments.length === 0) return [];
  const voices = await extract(segments);
  return Array.isArray(voices?.segments) ? voices.segments : [];
}

module.exports = {
  LINE_EVIDENCE_MIN_OVERLAP,
  MAX_EMBEDDING_BYTES,
  overlapFraction,
  evidenceForLine,
  recordsFromSegmentEmbeddings,
  captureRecordsFromVoices,
  shouldReadVoices,
  readClusterVoices,
  stashUploadEvidence,
  dropStashedEvidence,
  claimStashedEvidence,
  evidenceSegmentsForProvider,
};

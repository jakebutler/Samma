import type { TranscriptSegment } from "../stores/meetingRecordingStore";
import { normalizeTranscriptSegments } from "./transcriptSpeakerState";
import { mintSegmentId, withTranscriptSegmentIds } from "./transcriptSegmentIds";
import logger from "./logger";
export function parseTranscriptSegments(raw: string): TranscriptSegment[] {
  if (!raw.trimStart().startsWith("[")) return [];
  try {
    const parsed = JSON.parse(raw) as Array<{
      id?: string;
      text: string;
      source: "mic" | "system";
      timestamp?: number;
      recordingStartTimestamp?: number;
      endTimestamp?: number;
      speaker?: string;
      speakerName?: string;
      personId?: string;
      speakerNameFromUser?: boolean;
      recorderName?: string;
      speakerIsPlaceholder?: boolean;
      suggestedName?: string;
      suggestedProfileId?: number;
      speakerStatus?: TranscriptSegment["speakerStatus"];
      speakerLocked?: TranscriptSegment["speakerLocked"];
      speakerLockSource?: TranscriptSegment["speakerLockSource"];
      transcriptionSource?: TranscriptSegment["transcriptionSource"];
    }>;
    return normalizeTranscriptSegments(
      withTranscriptSegmentIds(parsed).map((s) => ({
        id: s.id,
        text: s.text,
        source: s.source,
        timestamp: s.timestamp,
        ...(Number.isFinite(s.recordingStartTimestamp)
          ? { recordingStartTimestamp: s.recordingStartTimestamp }
          : {}),
        ...(Number.isFinite(s.endTimestamp) ? { endTimestamp: s.endTimestamp } : {}),
        speaker: s.speaker,
        speakerName: s.speakerName,
        personId: s.personId,
        ...(s.speakerNameFromUser === true && { speakerNameFromUser: true }),
        recorderName: typeof s.recorderName === "string" ? s.recorderName : undefined,
        speakerIsPlaceholder: s.speakerIsPlaceholder,
        suggestedName: s.suggestedName,
        suggestedProfileId: s.suggestedProfileId,
        speakerStatus: s.speakerStatus,
        speakerLocked: s.speakerLocked,
        speakerLockSource: s.speakerLockSource,
        ...(s.transcriptionSource ? { transcriptionSource: s.transcriptionSource } : {}),
      }))
    );
  } catch (e) {
    logger.warn("Failed to parse transcript segments", e);
    return [];
  }
}

/**
 * The text of a transcript none of whose segments says who speaks (no speaker,
 * speaker name or source), joined with blank lines; null otherwise. Uploads
 * whose provider returned no speakers store their text this way, so note
 * actions run it as a plain transcript (#2666), not a meeting where every line
 * would be "Them". transcriptFormatter.js's `isSpeakerless` makes the same call
 * for exports.
 */
export function speakerlessTranscriptText(segments: TranscriptSegment[]): string | null {
  const speakerless =
    segments.length > 0 &&
    segments.every((segment) => !segment.source && !segment.speaker && !segment.speakerName);
  return speakerless ? segments.map((segment) => segment.text).join("\n\n") : null;
}

const isJsonArray = (raw: string): boolean => {
  try {
    return Array.isArray(JSON.parse(raw));
  } catch {
    return false;
  }
};

/**
 * Segments to seed a recording into a note with. Every save of that recording
 * writes its segments over the stored transcript, so a plain-text one (v1.6.0–
 * v1.6.5 meetings, or a recording with no segments) is carried as one segment.
 * It has no timestamp or speaker: live speaker identification skips it, new
 * finals sort after it, and export keeps rebasing on the new segments' times.
 */
export function parseSeedSegments(raw: string | null | undefined): TranscriptSegment[] {
  const text = raw?.trim();
  if (!text) return [];
  if (isJsonArray(text)) return parseTranscriptSegments(text);
  return [{ id: mintSegmentId(), text, source: "system" }];
}

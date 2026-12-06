// Generates a meeting note's typed after-action report when its transcript
// lands, so a meeting ends with its report already written. The lifecycle is
// the trigger (build spec section 04: report generation is post-meeting in
// batch): the note's own material — notes, meeting context, transcript — runs
// through the same template pipeline the note editor uses.
//
// Bound once from PersonalNotesView (one window), so a broadcast update never
// generates the report twice. The detection trigger that arms recording lives
// in PR #6 (browser-meeting detection); when it merges, its note-creation path
// needs no further wiring — reports hook the note lifecycle, not detection.

import { MEETING_TYPE_TEMPLATE_KEYS } from "../helpers/builtinActions";
import { resolveMeetingType } from "../helpers/meetingTypeClassifier";
import {
  parseTranscriptSegments,
  speakerlessTranscriptText,
} from "../utils/parseTranscriptSegments";
import {
  buildLlmTranscript,
  buildMeetingContext,
  collectKnownPeople,
} from "../utils/llmTranscript";
import { isNoteRecorder, recorderLlmLabel, resolveNoteRecorder } from "../utils/noteRecorder";
import { getActionName, useActionStore } from "./actionStore";
import { runBackgroundAction, type RunActionLabels } from "./actionProcessingStore";
import {
  getSettings,
  selectIsCloudNoteFormattingMode,
  selectPolicyEffectiveSettings,
  selectResolvedNoteFormatting,
} from "./settingsStore";
import { useMeetingRecordingStore } from "./meetingRecordingStore";
import { usePolicyStore } from "./policyStore";
import i18n from "../i18n";
import logger from "../utils/logger";
import type { NoteItem } from "../types/electron";

// One generation per note per session, whatever the broadcast churn.
const generatedNoteIds = new Set<number>();
// The override each note last broadcast, so a manual type change (the spec's
// "wrong type classified" edge) can replace the report in place.
const lastSeenOverride = new Map<number, string | null>();
// A premium batch transcript replaced a note's transcript after its report
// was already generated: the next broadcast of that note may regenerate the
// report from the premium text. One entry per swap, consumed by the run.
const premiumRegenerationNoteIds = new Set<number>();
let bound = false;

/**
 * Arms one report regeneration for a note whose transcript a premium batch
 * run just replaced (Phase 4a). Called by the premium swap before its
 * note-updated broadcast, so a report built from the local transcript is
 * rebuilt from the premium one.
 */
export function premiumTranscriptReplacedNote(noteId: number): void {
  premiumRegenerationNoteIds.add(noteId);
}

// enhancement_template_id stores the action's client_id, which for built-ins is
// their translation key. A report enhancement is one of the four typed
// templates — the only kind this trigger may replace.
function isReportEnhancement(templateId: string | null | undefined): boolean {
  return Boolean(
    templateId && Object.values(MEETING_TYPE_TEMPLATE_KEYS).includes(templateId as never)
  );
}

function reportLabels(): RunActionLabels {
  return {
    noModel: i18n.t("notes.actions.errors.noModel"),
    noEndpoint: i18n.t("notes.actions.errors.noEndpoint"),
    actionFailed: i18n.t("notes.actions.errors.actionFailed"),
  };
}

function makeContentHash(content: string): string {
  return String(content.length) + "-" + content.slice(0, 50);
}

// The typed report template for this note, or null for a general meeting
// (generic notes only) or one whose type has no template row.
function reportTemplateFor(note: NoteItem, calendarTitle: string | null) {
  const meetingType = resolveMeetingType({ override: note.meeting_type, calendarTitle });
  const templateKey = MEETING_TYPE_TEMPLATE_KEYS[meetingType];
  if (!templateKey) return null;
  const { actions } = useActionStore.getState();
  const template = actions.find(
    (action) => action.kind === "template" && action.translation_key === templateKey
  );
  return template ? { meetingType, template } : null;
}

async function maybeGenerateReport(note: NoteItem): Promise<void> {
  if (note.note_type !== "meeting") return;
  // A recording still streaming into this note is not over; its final persist
  // is the trigger. Broadcasts before then (title saves, participant edits)
  // fall through the same gates cheaply.
  const recording = useMeetingRecordingStore.getState();
  if (recording.isTranscribing && recording.recordingNoteId === note.id) return;
  const override = note.meeting_type ?? null;
  const overrideChanged =
    lastSeenOverride.has(note.id) && lastSeenOverride.get(note.id) !== override;
  lastSeenOverride.set(note.id, override);
  // Consumed once per swap, before any gate can return early, so a late
  // premium transcript always gets its regeneration attempt.
  const premiumRegeneration = premiumRegenerationNoteIds.delete(note.id);
  // The user already ran an action on this note; their choice stands — unless
  // what stands is one of this trigger's own reports and the type just
  // changed, or the premium transcript just landed, in which case the report
  // regenerates from the new material.
  if (note.enhanced_content?.trim() || note.enhancement_template_id) {
    if (
      !premiumRegeneration &&
      !(overrideChanged && isReportEnhancement(note.enhancement_template_id))
    )
      return;
  }
  // Nothing to report from.
  const transcript = note.transcript ?? "";
  if (!transcript.trim() && !note.content?.trim()) return;

  let calendarTitle: string | null = null;
  if (note.calendar_event_id) {
    try {
      const result = await window.electronAPI.gcalGetEvent?.(note.calendar_event_id);
      if (result?.success && result.event) calendarTitle = result.event.summary;
    } catch (error) {
      logger.warn(
        "Could not load the linked calendar event for classification",
        { error: (error as Error).message, noteId: note.id },
        "meeting"
      );
    }
  }
  const picked = reportTemplateFor(note, calendarTitle ?? note.title);
  if (!picked) return;
  // One generation per note per session — except a manual type change, which
  // replaces the report in place, or a premium transcript that just replaced
  // this note's transcript after the report was built. The action pipeline's
  // processing guard keeps a re-run from ever double-firing while one is in
  // flight.
  if (generatedNoteIds.has(note.id) && !overrideChanged && !premiumRegeneration) return;

  // A note recorded on this account is always "by the user" in the local-only
  // fork; resolveNoteRecorder still normalizes legacy rows.
  const recordedByUser = isNoteRecorder(note, null);
  const identity = resolveNoteRecorder({
    recordedByUser,
    user: null,
    recorder: null,
    participants: [],
  });
  const t = i18n.t;
  const selfLabel = recorderLlmLabel(identity, recordedByUser, t);
  const segments = parseTranscriptSegments(transcript);
  const speakerlessText = speakerlessTranscriptText(segments);
  const isMeetingNote = segments.length > 0 && speakerlessText === null;
  const speakerMappings: Record<string, string> = {};
  const mappingRows =
    (await window.electronAPI.getSpeakerMappings?.(note.id).catch(() => [])) || [];
  for (const mapping of mappingRows) speakerMappings[mapping.speaker_id] = mapping.display_name;

  const meetingContext = isMeetingNote ? buildMeetingContext(identity, selfLabel) : "";
  const formattedTranscript = isMeetingNote
    ? buildLlmTranscript(segments, speakerMappings, selfLabel, t, selfLabel)
    : (speakerlessText ?? transcript);
  const materialInput = [
    note.content?.trim() ? note.content : "",
    meetingContext,
    formattedTranscript.trim() ? `## Meeting Transcript\n${formattedTranscript}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
  if (!materialInput.trim()) return;

  const settings = getSettings();
  const effectiveSettings = selectPolicyEffectiveSettings(settings, usePolicyStore.getState());
  const isCloudMode = selectIsCloudNoteFormattingMode(effectiveSettings);
  const modelId = selectResolvedNoteFormatting(effectiveSettings).model;
  if (!isCloudMode && !modelId) {
    logger.info(
      "No local model configured; the typed report stays unwritten until one is",
      { noteId: note.id },
      "meeting"
    );
    return;
  }

  runBackgroundAction(
    note.id,
    materialInput,
    makeContentHash(`${note.content ?? ""}\n${transcript}`),
    // The overlay shows the run's name, so a built-in's is translated here.
    { ...picked.template, name: getActionName(picked.template, t) },
    {
      isCloudMode,
      modelId,
      isMeetingNote,
      hasPlainTranscript: Boolean(transcript.trim()) && !isMeetingNote,
      knownPeople: collectKnownPeople(identity, speakerMappings, segments),
      material: {
        notes: note.content ?? "",
        meetingContext,
        transcript: formattedTranscript,
      },
      fromSummary: false,
    },
    reportLabels()
  );
}

/**
 * Listens for note updates and generates typed after-action reports. Bind
 * once from the window that owns the notes UI; later calls are no-ops, so a
 * remount cannot double-bind.
 */
export function bindMeetingReportTrigger(): void {
  if (bound || typeof window === "undefined") return;
  if (!window.electronAPI.onNoteUpdated) return;
  bound = true;
  window.electronAPI.onNoteUpdated((note) => {
    if (note)
      void maybeGenerateReport(note).catch((error) => {
        logger.error(
          "Typed report generation failed",
          { error: (error as Error).message, noteId: note.id },
          "meeting"
        );
      });
  });
}

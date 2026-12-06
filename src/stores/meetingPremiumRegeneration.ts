/**
 * A premium batch transcript replaced a note's transcript after its report
 * was already generated: the next broadcast of that note may regenerate the
 * report from the premium text. One entry per swap, consumed by the run.
 *
 * A leaf module on purpose: the recording store signals the swap and the
 * report trigger consumes it, and neither may import the other (the store →
 * trigger import made the store module evaluate twice under the SSR loader).
 */

const premiumRegenerationNoteIds = new Set<number>();

/**
 * Arms one report regeneration for a note whose transcript a premium batch
 * run just replaced (Phase 4a). Called by the premium swap before its
 * note-updated broadcast, so a report built from the local transcript is
 * rebuilt from the premium one.
 */
export function premiumTranscriptReplacedNote(noteId: number): void {
  premiumRegenerationNoteIds.add(noteId);
}

/** Consumes the armed regeneration for a note, if any. */
export function consumePremiumRegeneration(noteId: number): boolean {
  return premiumRegenerationNoteIds.delete(noteId);
}

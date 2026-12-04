// Local-only fork: managed enterprise transcription was deleted with the
// cloud-account surface. The gates below keep their callers' shapes and resolve
// to the personal lanes — nothing is ever "managed".
import {
  isAssemblyAiRewriteAllowedByPolicy,
  isByokTranscriptionAllowed,
} from "../stores/policyRules";
import { usePolicyStore } from "../stores/policyStore";
import type { ManagedTranscriptionResolution } from "../helpers/transcriptionRoute";

export function canUseAssemblyAiRewrite(): boolean {
  return isAssemblyAiRewriteAllowedByPolicy(usePolicyStore.getState());
}

// Admission mirrors main: an optional managed cleanup can still process the verbatim transcript.
export function allowsPersonalDictationCleanup(): boolean {
  return true;
}

export function isByokTranscriptionModelAllowed(provider: string, model?: string): boolean {
  return isByokTranscriptionAllowed(
    usePolicyStore.getState(),
    provider,
    model,
    allowsPersonalDictationCleanup
  );
}

/**
 * Formerly true when managed STT resolved for the user. No managed route
 * exists in this fork, so it is always false.
 */
export function isManagedTranscriptionActive(): boolean {
  return false;
}

/**
 * Formerly the managed enterprise STT outcome. Undefined always: personal
 * routing proceeds.
 */
export function getManagedTranscriptionResolution(
  _operation: "batch" | "realtime" = "batch"
): ManagedTranscriptionResolution | undefined {
  return undefined;
}

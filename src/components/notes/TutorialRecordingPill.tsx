import { useEffect, useState } from "react";
import { observeTutorialDrafts, useTutorialDraftStore } from "../../stores/tutorialDraftStore";
import { TutorialDiscardDialog } from "./TutorialDiscardDialog";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { Loader2, Square, X } from "../icons";
import {
  bindTutorialRecorder,
  useTutorialRecordingStore,
} from "../../stores/tutorialRecordingStore";
import { cn } from "../lib/utils";
import { isControlPanelWindow } from "../../utils/windowContext";

// The tutorial session's control-panel surface (build spec Pillar 2): session
// status while a recording or generation runs, plus the two notices the spec
// requires the UI to say out loud — why click capture is unavailable (the
// manual-hotkey fallback) and which permission state refused a start.
const STATUS_KEY: Record<string, string> = {
  starting: "notes.tutorialPill.starting",
  recording: "notes.tutorialPill.recording",
  saveFailed: "notes.tutorialPill.errorStopFailed",
  stopping: "notes.tutorialPill.stopping",
  generating: "notes.tutorialPill.generating",
};

const ERROR_KEY: Record<string, string> = {
  screen_recording: "notes.tutorialPill.errorScreenRecording",
  needs_relaunch: "notes.tutorialPill.errorNeedsRelaunch",
  active: "notes.tutorialPill.alreadyActive",
  start_failed: "notes.tutorialPill.errorStartFailed",
  mic_unavailable: "notes.tutorialPill.errorMicUnavailable",
  stop_failed: "notes.tutorialPill.errorStopFailed",
  generation_failed: "notes.tutorialPill.errorGenerationFailed",
};

const CLICK_FALLBACK_KEY: Record<string, string> = {
  accessibility: "notes.tutorialPill.clickFallbackAccessibility",
  unavailable: "notes.tutorialPill.clickFallbackUnavailable",
};

export default function TutorialRecordingPill({ onViewDraft }: { onViewDraft?: () => void }) {
  const { t } = useTranslation();
  const status = useTutorialRecordingStore((s) => s.status);
  const error = useTutorialRecordingStore((s) => s.error);
  const narrationIncomplete = useTutorialRecordingStore((s) => s.narrationIncomplete);
  const screenshotsIncomplete = useTutorialRecordingStore((s) => s.screenshotsIncomplete);
  const captureWarningId = useTutorialRecordingStore((s) => s.captureWarningId);
  const clickFallback = useTutorialRecordingStore((s) => s.clickFallback);
  const stopAndGenerate = useTutorialRecordingStore((s) => s.stopAndGenerate);
  const dismissNotices = useTutorialRecordingStore((s) => s.dismissNotices);

  const ownsCapture = useTutorialRecordingStore((s) => s.ownsCapture);
  const savedDraftId = useTutorialRecordingStore((s) => s.savedDraftId);
  const savedDraft = useTutorialDraftStore((s) => s.drafts?.find((d) => d.id === savedDraftId));
  const sessionId = useTutorialRecordingStore((s) => s.sessionId);
  const abandon = useTutorialRecordingStore((s) => s.abandon);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  useEffect(() => {
    if (isControlPanelWindow()) bindTutorialRecorder();
  }, []);
  useEffect(() => {
    if (savedDraftId && isControlPanelWindow()) return observeTutorialDrafts();
  }, [savedDraftId]);
  const isIdle = status === "idle";
  const hasNotice = Boolean(
    error ||
    clickFallback ||
    savedDraft ||
    narrationIncomplete ||
    screenshotsIncomplete ||
    captureWarningId
  );
  if (isIdle && !hasNotice) return null;
  if (!isControlPanelWindow()) return null;

  const busy = !isIdle;
  const errorText = error ? t(ERROR_KEY[error] ?? "notes.tutorialPill.errorStartFailed") : null;
  const fallbackText = clickFallback
    ? CLICK_FALLBACK_KEY[clickFallback]
      ? t(CLICK_FALLBACK_KEY[clickFallback])
      : clickFallback
    : null;

  return createPortal(
    <div
      className="fixed top-2 left-1/2 -translate-x-1/2 z-30"
      style={
        {
          WebkitAppRegion: "no-drag",
          animation: "grow-to-bar 0.45s cubic-bezier(0.22, 1, 0.36, 1) both",
        } as React.CSSProperties
      }
    >
      <div
        className={cn(
          "flex items-center gap-2 h-9 px-3 rounded-xl",
          "bg-card/95 dark:bg-surface-2/95",
          "backdrop-blur-xl",
          "border border-primary/25 dark:border-primary/30",
          "shadow-elevated"
        )}
      >
        {busy && (
          <>
            {status === "recording" ? (
              <span
                className="w-2 h-2 rounded-full bg-red-500 motion-safe:animate-pulse"
                aria-hidden="true"
              />
            ) : status !== "saveFailed" ? (
              <Loader2
                aria-hidden="true"
                size={14}
                className="shrink-0 animate-spin text-foreground/60"
              />
            ) : null}
            <span className="text-xs font-medium text-foreground/80 whitespace-nowrap">
              {t(STATUS_KEY[status] ?? STATUS_KEY.recording)}
            </span>
            {status === "saveFailed" && (
              <>
                <button
                  className="rounded-md px-2 py-1 text-xs text-primary hover:bg-primary/10 focus-visible:ring-2"
                  type="button"
                  onClick={() => void stopAndGenerate()}
                >
                  {t("notes.tutorialPill.retrySave")}
                </button>
                <button
                  className="rounded-md px-2 py-1 text-xs hover:bg-foreground/10 focus-visible:ring-2"
                  type="button"
                  onClick={() => setConfirmId(sessionId)}
                >
                  {t("notes.tutorialPill.discard")}
                </button>
                {confirmId && confirmId === sessionId && (
                  <TutorialDiscardDialog
                    id={confirmId}
                    unsaved
                    onClose={() => setConfirmId(null)}
                    onDiscard={(id) => void abandon(id)}
                  />
                )}
                {error === "discard_failed" && (
                  <span role="alert">{t("notes.tutorialPill.discardFailed")}</span>
                )}
              </>
            )}
            {status === "recording" && ownsCapture && (
              <button
                type="button"
                onClick={() => void stopAndGenerate()}
                aria-label={t("notes.tutorialPill.stop")}
                title={t("notes.tutorialPill.stop")}
                className={cn(
                  "flex items-center justify-center w-7 h-7 rounded-lg",
                  "transition-colors duration-150",
                  "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring/30",
                  "bg-primary/10 hover:bg-primary/18 active:bg-primary/25 text-primary"
                )}
              >
                <Square size={12} fill="currentColor" />
              </button>
            )}
          </>
        )}

        {hasNotice && status !== "saveFailed" && (
          <div className="flex items-center gap-2">
            {savedDraft && (
              <>
                <span role="status">
                  {savedDraft.busy
                    ? t(`notes.tutorialDrafts.phases.${savedDraft.phase}`)
                    : savedDraft.failure
                      ? t(`notes.tutorialDrafts.errors.${savedDraft.failure.code}`)
                      : t("notes.tutorialPill.saved")}
                </span>
                {!savedDraft.busy && (
                  <button
                    type="button"
                    className="text-xs text-primary focus-visible:ring-2 focus-visible:ring-ring rounded-md px-2 py-1"
                    onClick={() => {
                      useTutorialDraftStore.setState({ requestedDraftId: savedDraftId });
                      onViewDraft?.();
                    }}
                  >
                    {t("notes.tutorialDrafts.viewDraft")}
                  </button>
                )}
              </>
            )}
            {errorText && (
              <span className="text-xs font-medium text-red-600 dark:text-red-400 whitespace-nowrap">
                {errorText}
              </span>
            )}
            {narrationIncomplete && (
              <span role="status" className="text-xs">
                {t("notes.tutorialPill.errorAudioCaptureFailed")}
              </span>
            )}
            {(screenshotsIncomplete || savedDraft?.screenshotsIncomplete || captureWarningId) && (
              <span role="status" className="text-xs">
                {t("notes.tutorialPill.errorCaptureFailed")}
              </span>
            )}
            {fallbackText && (
              <span className="text-xs font-medium text-amber-600 dark:text-amber-400 whitespace-nowrap max-w-[24rem]">
                {fallbackText}
              </span>
            )}
            <button
              type="button"
              onClick={dismissNotices}
              aria-label={t("notes.tutorialPill.dismiss")}
              title={t("notes.tutorialPill.dismiss")}
              className={cn(
                "flex items-center justify-center w-6 h-6 rounded-md shrink-0",
                "transition-colors duration-150",
                "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring/30",
                "hover:bg-foreground/8 text-foreground/60 hover:text-foreground"
              )}
            >
              <X size={12} />
            </button>
          </div>
        )}
      </div>
    </div>,
    document.body
  );
}

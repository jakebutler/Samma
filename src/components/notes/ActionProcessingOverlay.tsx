import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Check } from "../icons";
import { cn } from "../lib/utils";
import { Button } from "../ui/button";
import { blurBehindOverlays } from "../ui/overlayBlur";
import { SammaWave } from "../brand/SammaWave";
import type { ActionProcessingState } from "../../hooks/useActionProcessing";
import type { NoteActionProgress } from "../../stores/actionProcessingStore";

// The card's tint mixed into the background rather than laid over it: opaque, so on Linux, with
// no blur, the note's text doesn't show through the label.
const OPAQUE_ACCENT_CARD =
  "bg-[color-mix(in_oklab,var(--color-accent)_6%,var(--color-background))] dark:bg-[color-mix(in_oklab,var(--color-accent)_8%,var(--color-background))]";
const OPAQUE_SUCCESS_CARD =
  "bg-[color-mix(in_oklab,var(--color-success)_6%,var(--color-background))] dark:bg-[color-mix(in_oklab,var(--color-success)_8%,var(--color-background))]";

interface ActionProcessingOverlayProps {
  state: ActionProcessingState;
  actionName: string | null;
  /** Set while a long note is summarised in parts. */
  progress?: NoteActionProgress | null;
  /** Offered while processing: a run in parts takes minutes, and only quitting stopped it before. */
  onCancel?: () => void;
}

export default function ActionProcessingOverlay({
  state,
  actionName,
  progress = null,
  onCancel,
}: ActionProcessingOverlayProps) {
  const { t } = useTranslation();
  // A mount mid-run is a note switch (NoteEditor is keyed by note id); the
  // overlay must show without waiting for a state change that already happened.
  const [visible, setVisible] = useState(state !== "idle");
  const [prevState, setPrevState] = useState(state);

  if (state !== prevState) {
    setPrevState(state);
    if (state === "processing" || state === "success") {
      setVisible(true);
    }
  }

  useEffect(() => {
    if (state !== "idle") return;
    const id = setTimeout(() => setVisible(false), 300);
    return () => clearTimeout(id);
  }, [state]);

  if (!visible) return null;

  const isSuccess = state === "success";
  const isFadingOut = state === "idle";

  return (
    // No blur on Linux: Linux can composite on the CPU, which would redraw it on every frame
    // of an animation above it for as long as an action runs (#2298). A denser tint stands in.
    <div
      className={cn(
        "absolute inset-0 z-[5] flex items-center justify-center",
        blurBehindOverlays
          ? "bg-background/60 dark:bg-background/70 backdrop-blur-md"
          : "bg-background/90",
        "transition-opacity duration-300",
        isFadingOut && "opacity-0 pointer-events-none"
      )}
      style={!isFadingOut ? { animation: "float-up 0.25s ease-out" } : undefined}
    >
      <div
        className={cn(
          "relative flex flex-col items-center gap-2.5",
          isSuccess
            ? "border-success/12 dark:border-success/15"
            : "border-accent/12 dark:border-accent/15",
          blurBehindOverlays
            ? cn(
                isSuccess ? "bg-success/6 dark:bg-success/8" : "bg-accent/6 dark:bg-accent/8",
                "backdrop-blur-xl"
              )
            : isSuccess
              ? OPAQUE_SUCCESS_CARD
              : OPAQUE_ACCENT_CARD,
          "min-w-56 overflow-hidden border rounded-2xl px-7 pt-4 pb-10 shadow-elevated",
          "transition-colors duration-300"
        )}
      >
        {isSuccess ? (
          <div className="flex items-center gap-2">
            <Check size={14} className="text-success" />
            <span className="text-[13px] font-medium text-foreground tracking-tight">
              {t("notes.actions.done")}
            </span>
          </div>
        ) : (
          <>
            <span className="text-[13px] font-medium text-foreground tracking-tight">
              {actionName}
            </span>
            {progress ? (
              <span className="text-[11px] text-muted-foreground tracking-tight">
                {t("notes.actions.chunkProgress", { step: progress.step, total: progress.total })}
              </span>
            ) : null}
            {onCancel ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={onCancel}
                className="relative z-10 h-6 px-2 text-[11px] text-muted-foreground hover:text-foreground"
              >
                {t("common.cancel")}
              </Button>
            ) : null}
          </>
        )}
        {/* The work in progress, as the brand wave: it drifts while the action runs
            and rests once it is done. Still on Linux, which can composite on the CPU
            and would redraw it on every frame (#2298). */}
        <SammaWave
          variant="ribbon"
          speed={14}
          still={isSuccess || !blurBehindOverlays}
          className={cn(
            "absolute inset-x-0 bottom-0 h-8 transition-opacity duration-500",
            isSuccess ? "opacity-40" : "opacity-90"
          )}
        />
      </div>
    </div>
  );
}

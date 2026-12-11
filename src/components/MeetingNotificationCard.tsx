import type { ReactNode } from "react";
import { X } from "./icons";
import { cn } from "./lib/utils";
import { BRAND_GLASS_SURFACE } from "./ui/gradientCircle";
import { SammaTile } from "./brand/SammaMark";
import { SammaWave } from "./brand/SammaWave";

interface MeetingNotificationCardProps {
  title: string;
  body: string;
  startLabel: string;
  onStart?: () => void;
  picker?: ReactNode;
  /** Optional row below the main card content (e.g. the premium picker). */
  footer?: ReactNode;
  busy?: boolean;
  dismissLabel?: string;
  onDismiss?: () => void;
  ignoreLabel?: string;
  onIgnore?: () => void;
  /** Controls the close button's hover fade. Ignored when `onDismiss` is absent. */
  closeVisible?: boolean;
  className?: string;
  onMouseEnter?: () => void;
  onMouseLeave?: () => void;
}

/**
 * Presentational only — shared by the live always-on-top overlay
 * (`MeetingNotificationOverlay`) and the onboarding preview so the two never
 * drift. Behaviour (slide animation, IPC, hover) is layered on by the caller
 * via `className` and the handler props.
 */
export function MeetingNotificationCard({
  title,
  body,
  startLabel,
  onStart,
  picker,
  footer,
  busy = false,
  dismissLabel,
  onDismiss,
  ignoreLabel,
  onIgnore,
  closeVisible = true,
  className = "",
  onMouseEnter,
  onMouseLeave,
}: MeetingNotificationCardProps) {
  return (
    <div
      className={[
        "relative",
        "bg-card/95 dark:bg-surface-2/95 backdrop-blur-xl",
        "border border-border/80 dark:border-border-subtle/70",
        "rounded-2xl shadow-(--shadow-float) p-3",
        picker ? "min-h-[64px] flex flex-col justify-center" : "",
        className,
      ].join(" ")}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
    >
      {onDismiss && (
        <button
          data-meeting-region="dismiss"
          onClick={onDismiss}
          disabled={busy}
          aria-label={dismissLabel}
          className={[
            "absolute -left-2 -top-2 z-10 size-6 rounded-full",
            "flex items-center justify-center",
            "bg-card dark:bg-surface-2 border border-border/70 dark:border-border-subtle/60 shadow-sm",
            "text-muted-foreground/70 hover:text-foreground hover:bg-muted",
            "transition-all duration-150",
            closeVisible ? "opacity-100 scale-100" : "opacity-0 scale-75 pointer-events-none",
          ].join(" ")}
        >
          <X className="size-3" />
        </button>
      )}

      {/* The wave rests along the card's lower edge, behind the text. Its own
          clip, since the dismiss button hangs outside the card's corner. */}
      <div className="pointer-events-none absolute inset-0 overflow-hidden rounded-[inherit]">
        <SammaWave speed={30} className="absolute inset-x-0 bottom-0 h-4 opacity-25" />
      </div>

      <div className="flex items-center gap-2.5">
        <SammaTile animated className="relative size-9 rounded-[10px]" />

        <div className="relative flex-1 min-w-0">
          <p className="truncate text-[13px] font-semibold text-foreground leading-tight tracking-[-0.01em]">
            {title}
          </p>
          <p className="text-[12px] text-muted-foreground leading-snug mt-0.5 break-words">
            {body}
          </p>
          {onIgnore && (
            <button
              type="button"
              onClick={onIgnore}
              disabled={busy}
              className="mt-1 text-start text-[11px] leading-tight break-words text-muted-foreground underline-offset-2 hover:text-foreground hover:underline disabled:opacity-60"
            >
              {ignoreLabel}
            </button>
          )}
        </div>

        <div
          className={cn(
            BRAND_GLASS_SURFACE,
            "meeting-folder-compound relative shrink-0 inline-flex items-stretch rounded-full"
          )}
        >
          <button
            onClick={onStart}
            disabled={busy}
            className="whitespace-nowrap rounded-full px-3 py-1.5 text-[12px] font-semibold hover:brightness-110 active:brightness-95 disabled:opacity-60"
          >
            {startLabel}
          </button>
          {picker}
        </div>
      </div>
      {/* Must sit outside the row above: a w-full child in that flex row
          claims the card width and squeezes the title/body into a sliver. */}
      {footer ? <div className="mt-1.5 w-full">{footer}</div> : null}
    </div>
  );
}

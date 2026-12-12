import { useId } from "react";
import { cn } from "../lib/utils";

// Wave ribbon from the app icon, cut to a 24px box.
const RIBBON =
  "M0 14.2C1.6 14.2 2.4 9.6 4.6 9.6S7.4 13.4 9.4 13.4 12 6.4 14.6 6.4 17.4 12 19.4 12 22.4 9.4 24 9.4V16.6C20.4 18.6 16.6 15.8 12.6 17.2S4.4 16.6 0 18.2Z";
const CREST =
  "M0 14.2C1.6 14.2 2.4 9.6 4.6 9.6S7.4 13.4 9.4 13.4 12 6.4 14.6 6.4 17.4 12 19.4 12 22.4 9.4 24 9.4";

// Bold S from the Dock icon, simplified for 11–32px. Shared by mark + tile.
// Path was authored mirrored; always render with scale(-1,1).
export const SAMMA_LETTER_S =
  "M16.7 8.1c0-1.95-1.65-3.4-4.15-3.4-2.6 0-4.35 1.5-4.5 3.65h2.5c.12-.98.92-1.7 2-1.7 1.08 0 1.75.55 1.75 1.42 0 .82-.52 1.28-1.9 1.78l-1.62.56c-2.4.85-3.55 2.02-3.55 4.1 0 2.42 1.98 4.1 4.82 4.1 2.9 0 4.82-1.62 5.02-4h-2.55c-.15 1.12-1.08 2.05-2.45 2.05-1.32 0-2.2-.7-2.2-1.78 0-.92.55-1.45 2.02-1.98l1.58-.55c2.48-.9 3.78-2.08 3.78-4.25z";
export const SAMMA_LETTER_S_TRANSFORM = "translate(24 0) scale(-1 1)";

interface SammaMarkProps {
  size?: number;
  className?: string;
}

/**
 * One-colour brand mark: the Dock icon’s S. Draws in `currentColor` so it
 * still reads at ~11px and tints with the surface (agent, chat, onboarding).
 */
export function SammaMark({ size = 24, className }: SammaMarkProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      className={className}
      aria-hidden="true"
    >
      <path d={SAMMA_LETTER_S} fill="currentColor" transform={SAMMA_LETTER_S_TRANSFORM} />
    </svg>
  );
}

interface SammaTileProps {
  className?: string;
  /** Lets the wave drift. Off by default: most tiles sit beside text. */
  animated?: boolean;
  /** Seconds for the wave to travel its loop, when animated. */
  speed?: number;
  /** Corner radius as a share of the tile's width. */
  rounding?: number;
}

/**
 * Compact Dock icon: ink tile, blue→teal wave, pearl S. Same family as
 * `src/assets/icon.png` — use this beside wordmarks; keep the PNG for Dock/OG.
 */
export function SammaTile({ className, animated = false, speed, rounding = 0.26 }: SammaTileProps) {
  const id = useId();
  const radius = 24 * rounding;
  return (
    <svg viewBox="0 0 24 24" className={cn("samma-tile shrink-0", className)} aria-hidden="true">
      <defs>
        <linearGradient id={`${id}-ink`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="var(--tile-ink-top)" />
          <stop offset="1" stopColor="var(--tile-ink-bottom)" />
        </linearGradient>
        <radialGradient id={`${id}-aurora`} cx="0.2" cy="0.05" r="0.8">
          <stop offset="0" stopColor="var(--color-wave-from)" stopOpacity="0.75" />
          <stop offset="0.45" stopColor="var(--color-wave-to)" stopOpacity="0.4" />
          <stop offset="1" stopColor="var(--color-wave-to)" stopOpacity="0" />
        </radialGradient>
        <linearGradient
          id={`${id}-wave`}
          gradientUnits="userSpaceOnUse"
          x1="0"
          y1="0"
          x2="24"
          y2="0"
          spreadMethod="reflect"
        >
          <stop offset="0" stopColor="var(--tile-wave-from)" />
          <stop offset="1" stopColor="var(--tile-wave-to)" />
        </linearGradient>
        <linearGradient id={`${id}-letter`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#f7fafc" />
          <stop offset="1" stopColor="#d8e2ee" />
        </linearGradient>
        <clipPath id={`${id}-clip`}>
          <rect width="24" height="24" rx={radius} />
        </clipPath>
      </defs>
      <g clipPath={`url(#${id}-clip)`}>
        <rect width="24" height="24" fill={`url(#${id}-ink)`} />
        <rect width="24" height="24" fill={`url(#${id}-aurora)`} />
        <g
          className={animated ? "samma-tile-wave" : undefined}
          style={animated && speed ? { animationDuration: `${speed}s` } : undefined}
        >
          <path d={RIBBON} fill={`url(#${id}-wave)`} />
          <path d={CREST} stroke="#ffffff" strokeOpacity="0.55" strokeWidth="0.7" fill="none" />
          <g transform="translate(48 0) scale(-1 1)">
            <path d={RIBBON} fill={`url(#${id}-wave)`} />
            <path d={CREST} stroke="#ffffff" strokeOpacity="0.55" strokeWidth="0.7" fill="none" />
          </g>
          <g transform="translate(48 0)">
            <path d={RIBBON} fill={`url(#${id}-wave)`} />
            <path d={CREST} stroke="#ffffff" strokeOpacity="0.55" strokeWidth="0.7" fill="none" />
          </g>
        </g>
        <g transform={SAMMA_LETTER_S_TRANSFORM}>
          <path d={SAMMA_LETTER_S} fill="rgb(0 0 0 / 0.28)" transform="translate(0 0.55)" />
          <path d={SAMMA_LETTER_S} fill={`url(#${id}-letter)`} />
        </g>
      </g>
      <rect
        x="0.3"
        y="0.3"
        width="23.4"
        height="23.4"
        rx={radius - 0.3}
        fill="none"
        stroke="#ffffff"
        strokeOpacity="0.14"
        strokeWidth="0.6"
      />
    </svg>
  );
}

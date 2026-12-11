import { useId } from "react";
import { cn } from "../lib/utils";

// The wave ribbon from the app icon, cut to a 24px box: three uneven crests
// over a slow underside.
const RIBBON =
  "M0 14.2C1.6 14.2 2.4 9.6 4.6 9.6S7.4 13.4 9.4 13.4 12 6.4 14.6 6.4 17.4 12 19.4 12 22.4 9.4 24 9.4V16.6C20.4 18.6 16.6 15.8 12.6 17.2S4.4 16.6 0 18.2Z";
const CREST =
  "M0 14.2C1.6 14.2 2.4 9.6 4.6 9.6S7.4 13.4 9.4 13.4 12 6.4 14.6 6.4 17.4 12 19.4 12 22.4 9.4 24 9.4";

// The one-colour mark: a disc whose lower half is the tide, the wave as its
// waterline. Solid shapes rather than thin strokes, so it still reads at 11px.
const MARK_TIDE = "M2.9 12.6C6 8.6 8.8 8.6 12 12.6S18 16.6 21.1 12.6A9.1 9.1 0 0 1 2.9 12.6Z";

interface SammaMarkProps {
  size?: number;
  className?: string;
}

/**
 * The brand mark in one colour: a ring half-filled by the wave. Draws in
 * `currentColor`.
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
      <circle cx="12" cy="12" r="9.1" stroke="currentColor" strokeWidth="1.8" />
      <path d={MARK_TIDE} fill="currentColor" />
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
 * The app icon without its letter: the ink tile, the aurora in its top corner
 * and the blue-to-teal wave. Size it with `className` (it fills its box).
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
        <clipPath id={`${id}-clip`}>
          <rect width="24" height="24" rx={radius} />
        </clipPath>
      </defs>
      <g clipPath={`url(#${id}-clip)`}>
        <rect width="24" height="24" fill={`url(#${id}-ink)`} />
        <rect width="24" height="24" fill={`url(#${id}-aurora)`} />
        {/* Two ribbons side by side, the second mirrored, so one tile-width of
            travel loops. */}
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

import { useId, type CSSProperties } from "react";
import { cn } from "../lib/utils";

// One period of the app icon's wave, drawn twice so a shift of exactly one
// period loops without a seam.
const PERIOD = 600;
const HEIGHT = 100;
const SAMPLES = 60;

interface Harmonic {
  /** Whole cycles per period, so the curve meets itself at the seam. */
  cycles: number;
  amplitude: number;
  phase: number;
}

// Uneven crests, as on the icon: a slow swell carrying two smaller ripples.
const CRESTS: Harmonic[] = [
  { cycles: 2, amplitude: 0.52, phase: 0.4 },
  { cycles: 3, amplitude: 0.3, phase: 2.1 },
  { cycles: 5, amplitude: 0.18, phase: 4.4 },
];
const SWELL: Harmonic[] = [
  { cycles: 1, amplitude: 0.62, phase: 1.2 },
  { cycles: 2, amplitude: 0.38, phase: 3.3 },
];

function edge(harmonics: Harmonic[], middle: number, reach: number): [number, number][] {
  const points: [number, number][] = [];
  for (let i = 0; i <= SAMPLES * 2; i++) {
    const x = (i / SAMPLES) * PERIOD;
    const angle = (i / SAMPLES) * Math.PI * 2;
    const lift = harmonics.reduce(
      (sum, h) => sum + h.amplitude * Math.sin(angle * h.cycles + h.phase),
      0
    );
    points.push([x, middle - lift * reach]);
  }
  return points;
}

const line = (points: [number, number][]) =>
  points.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(1)} ${y.toFixed(2)}`).join("");

interface Layer {
  top: string;
  shape: string;
}

function buildLayer(harmonics: Harmonic[], middle: number, reach: number, ribbon: boolean): Layer {
  const top = edge(harmonics, middle, reach);
  if (!ribbon) {
    return { top: line(top), shape: `${line(top)}L${PERIOD * 2} ${HEIGHT}L0 ${HEIGHT}Z` };
  }
  // The ribbon's underside is the slow swell alone, so its thickness breathes.
  const under = edge(SWELL, middle + 34, 7).reverse();
  return {
    top: line(top),
    shape: `${line(top)}${under.map(([x, y]) => `L${x.toFixed(1)} ${y.toFixed(2)}`).join("")}Z`,
  };
}

const LAYERS = {
  tide: { back: buildLayer(SWELL, 46, 20, false), front: buildLayer(CRESTS, 56, 26, false) },
  ribbon: { back: buildLayer(SWELL, 44, 20, true), front: buildLayer(CRESTS, 44, 26, true) },
};

interface SammaWaveProps {
  /** `tide` fills down to the bottom edge; `ribbon` is the icon's floating band. */
  variant?: keyof typeof LAYERS;
  /** Seconds for the front layer to travel one period. */
  speed?: number;
  /** A still wave, for places where motion would compete with content. */
  still?: boolean;
  className?: string;
  style?: CSSProperties;
}

/**
 * The app icon's wave as a calm, endlessly drifting band. Decorative only.
 * Each layer is one wide element moved by `transform`, so the drift is
 * composited and never repaints; under reduced motion it rests in place.
 * The caller positions it (`absolute` or `relative`) and gives it a height.
 */
export function SammaWave({
  variant = "tide",
  speed = 26,
  still = false,
  className,
  style,
}: SammaWaveProps) {
  const id = useId();
  const { back, front } = LAYERS[variant];
  const drift = (seconds: number): CSSProperties =>
    still ? {} : { animation: `samma-wave-drift ${seconds}s linear infinite` };

  return (
    <div
      aria-hidden="true"
      className={cn("pointer-events-none overflow-hidden", className)}
      style={style}
    >
      <svg
        className="samma-wave-layer"
        style={{ width: "260%", opacity: 0.42, ...drift(speed * 1.7) }}
        viewBox={`0 0 ${PERIOD * 2} ${HEIGHT}`}
        preserveAspectRatio="none"
      >
        <path d={back.shape} fill="var(--color-wave-to)" />
      </svg>
      <svg
        className="samma-wave-layer"
        style={{ width: "200%", ...drift(speed) }}
        viewBox={`0 0 ${PERIOD * 2} ${HEIGHT}`}
        preserveAspectRatio="none"
      >
        <defs>
          {/* Repeats once per period, so the colour loops with the shape. */}
          <linearGradient id={`${id}-fill`} x1="0" x2="1" y1="0" y2="0">
            <stop offset="0" stopColor="var(--color-wave-from)" />
            <stop offset="0.25" stopColor="var(--color-wave-to)" />
            <stop offset="0.5" stopColor="var(--color-wave-from)" />
            <stop offset="0.75" stopColor="var(--color-wave-to)" />
            <stop offset="1" stopColor="var(--color-wave-from)" />
          </linearGradient>
        </defs>
        <path d={front.shape} fill={`url(#${id}-fill)`} />
        <path
          d={front.top}
          fill="none"
          stroke="var(--color-wave-crest)"
          strokeWidth="1.25"
          vectorEffect="non-scaling-stroke"
        />
      </svg>
    </div>
  );
}

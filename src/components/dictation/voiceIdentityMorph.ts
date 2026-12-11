// The pill's identity is the brand's tide mark: a ring half-filled by the wave.
// For the assistant the ring grows a speech-bubble corner and a spark rises
// over the waterline. Both contours share one cubic structure, so the change
// is a real geometry morph rather than a cross-fade.

/** The assistant's spark (24x24 viewBox, drawn with currentColor). */
export const AGENT_SPARK_PATH =
  "M15.2 6.7Q15.5 8.9 17.7 9.2Q15.5 9.5 15.2 11.7Q14.9 9.5 12.7 9.2Q14.9 8.9 15.2 6.7Z";

type CubicCurve = readonly [number, number, number, number, number, number];

interface CubicPath {
  start: readonly [number, number];
  curves: readonly CubicCurve[];
}

interface MorphPair {
  from: CubicPath;
  to: CubicPath;
}

// A circle of radius 9.1 around the centre, drawn from its lower-left.
const LISTENING_RING: CubicPath = {
  start: [5.565, 18.435],
  curves: [
    [2.011, 14.881, 2.011, 9.119, 5.565, 5.565],
    [9.119, 2.011, 14.881, 2.011, 18.435, 5.565],
    [21.989, 9.119, 21.989, 14.881, 18.435, 18.435],
    [14.881, 21.989, 9.119, 21.989, 5.565, 18.435],
  ],
};

// The same circle with its lower-left pulled out to a speech-bubble corner.
const AGENT_BUBBLE: CubicPath = {
  start: [3.4, 20.6],
  curves: [
    [3, 16.5, 2, 9.1, 5.565, 5.565],
    [9.119, 2.011, 14.881, 2.011, 18.435, 5.565],
    [21.989, 9.119, 21.989, 14.881, 18.435, 18.435],
    [14.881, 21.989, 7.5, 21, 3.4, 20.6],
  ],
};

// The water under the wave: the waterline, then the contour's lower edge.
const WATERLINE: readonly CubicCurve[] = [
  [6, 8.6, 8.8, 8.6, 12, 12.6],
  [15.2, 16.6, 18, 16.6, 21.1, 12.6],
  [21, 17.4, 17, 21.1, 12, 21.1],
];

const LISTENING_TIDE: CubicPath = {
  start: [2.9, 12.6],
  curves: [...WATERLINE, [7, 21.1, 3, 17.4, 2.9, 12.6]],
};

const AGENT_TIDE: CubicPath = {
  start: [2.9, 12.6],
  curves: [...WATERLINE, [3.2, 22.2, 2.4, 21.4, 2.9, 12.6]],
};

const MORPH_PATHS = {
  shell: { from: LISTENING_RING, to: AGENT_BUBBLE },
  tide: { from: LISTENING_TIDE, to: AGENT_TIDE },
} satisfies Record<string, MorphPair>;

export const VOICE_IDENTITY_MORPH_DURATION_MS = 480;

const interpolate = (from: number, to: number, progress: number) => from + (to - from) * progress;

const format = (value: number) => Number(value.toFixed(3));

const interpolatePath = ({ from, to }: MorphPair, progress: number) => {
  const startX = format(interpolate(from.start[0], to.start[0], progress));
  const startY = format(interpolate(from.start[1], to.start[1], progress));
  const curves = from.curves.map((curve, curveIndex) => {
    const target = to.curves[curveIndex];
    const values = curve.map((value, valueIndex) =>
      format(interpolate(value, target[valueIndex], progress))
    );
    return `C${values.join(" ")}`;
  });
  return `M${startX} ${startY}${curves.join("")}Z`;
};

const smoothRange = (progress: number, start: number, end: number) => {
  const normalized = Math.min(1, Math.max(0, (progress - start) / (end - start)));
  return normalized * normalized * (3 - 2 * normalized);
};

export const resolveVoiceIdentityMorphPaths = (progress: number) => {
  const boundedProgress = Math.min(1, Math.max(0, progress));
  return {
    shell: interpolatePath(MORPH_PATHS.shell, boundedProgress),
    tide: interpolatePath(MORPH_PATHS.tide, boundedProgress),
    // The spark arrives once the corner is under way, so the bubble reads
    // first and the spark as its last beat.
    sparkOpacity: smoothRange(boundedProgress, 0.35, 0.9),
  };
};

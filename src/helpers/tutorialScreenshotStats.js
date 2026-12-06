// Near-uniform screenshot detection (build spec edge case: apps that block
// screen capture produce black frames, and the generator flags a step whose
// screenshot is near-uniform). Pure — the sampling grid and the spread rule
// are pinned by test; the caller hands in raw bitmap bytes.

// Electron nativeImage.toBitmap() returns BGRA on every platform.
const DEFAULT_BYTES_PER_PIXEL = 4;
// Blue channel sits first in BGRA.
const BGRA_BLUE = 0;
const BGRA_GREEN = 1;
const BGRA_RED = 2;
// Grid density: enough samples to see UI structure, few enough to stay cheap
// on a capture-critical path.
const MAX_SAMPLES = 4096;
// A uniform frame (solid color, DRM black) has essentially no luminance
// spread; real UI — even a plain document — varies more than this.
const DEFAULT_MAX_DEVIATION = 2.5;

/**
 * Samples a grid of luminance values from a raw bitmap.
 * @param {{ data: Uint8Array|Buffer, width: number, height: number, bytesPerPixel?: number, rowStride?: number }} bitmap
 * @returns {number[]} 0–255 luminance samples
 */
export function luminanceSamples({
  data,
  width,
  height,
  bytesPerPixel = DEFAULT_BYTES_PER_PIXEL,
  rowStride,
}) {
  const stride = rowStride ?? width * bytesPerPixel;
  // Area-based step gets close to MAX_SAMPLES but ceil-rounding on both axes
  // can overshoot it, so widen the step until the grid actually fits.
  let step = Math.max(1, Math.floor(Math.sqrt((width * height) / MAX_SAMPLES)));
  while (Math.ceil(width / step) * Math.ceil(height / step) > MAX_SAMPLES) step += 1;
  const samples = [];
  for (let y = 0; y < height; y += step) {
    for (let x = 0; x < width; x += step) {
      const offset = y * stride + x * bytesPerPixel;
      const blue = data[offset + BGRA_BLUE];
      const green = data[offset + BGRA_GREEN];
      const red = data[offset + BGRA_RED];
      samples.push(0.299 * red + 0.587 * green + 0.114 * blue);
    }
  }
  return samples;
}

/**
 * @param {number[]} samples
 * @returns {number} population standard deviation of the samples
 */
export function luminanceStandardDeviation(samples) {
  if (samples.length < 2) return 0;
  const mean = samples.reduce((sum, value) => sum + value, 0) / samples.length;
  const squaredSpread = samples.reduce((sum, value) => sum + (value - mean) ** 2, 0);
  return Math.sqrt(squaredSpread / samples.length);
}

/**
 * @param {number[]} samples
 * @param {{ maxDeviation?: number }} [options]
 * @returns {boolean} true when the frame is near-uniform (likely DRM/black)
 */
export function isNearUniformLuminance(samples, { maxDeviation = DEFAULT_MAX_DEVIATION } = {}) {
  if (samples.length < 2) return true;
  return luminanceStandardDeviation(samples) <= maxDeviation;
}

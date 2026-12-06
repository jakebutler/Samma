const test = require("node:test");
const assert = require("node:assert/strict");

const {
  luminanceSamples,
  luminanceStandardDeviation,
  isNearUniformLuminance,
} = require("../../src/helpers/tutorialScreenshotStats.js");

// A solid black frame (DRM capture block) vs. real UI: the grid sampler and
// the deviation rule the generator's "near-uniform" warning rides on.

function solidBitmap(value, width = 64, height = 64) {
  const data = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    data[i * 4] = value; // B
    data[i * 4 + 1] = value; // G
    data[i * 4 + 2] = value; // R
  }
  return { data, width, height };
}

test("a solid black frame is near-uniform (DRM block)", () => {
  const bitmap = solidBitmap(0);
  const samples = luminanceSamples(bitmap);
  assert.equal(isNearUniformLuminance(samples), true);
});

test("a solid white frame is near-uniform too", () => {
  const samples = luminanceSamples(solidBitmap(255));
  assert.equal(isNearUniformLuminance(samples), true);
});

test("text-like structure breaks uniformity", () => {
  const width = 64;
  const height = 64;
  const data = Buffer.alloc(width * height * 4);
  // A dark background with a bright block of "text" rows.
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const value = y % 4 < 2 && x > 8 && x < 56 ? 230 : 20;
      const offset = (y * width + x) * 4;
      data[offset] = value;
      data[offset + 1] = value;
      data[offset + 2] = value;
    }
  }
  const samples = luminanceSamples({ data, width, height });
  assert.equal(isNearUniformLuminance(samples), false);
  assert.ok(luminanceStandardDeviation(samples) > 2.5);
});

test("two samples of the same value carry no spread", () => {
  assert.equal(luminanceStandardDeviation([128, 128]), 0);
});

test("fewer than two samples count as uniform", () => {
  assert.equal(isNearUniformLuminance([100]), true);
});

test("samples stay within the grid budget on large frames", () => {
  const width = 3840;
  const height = 2160;
  const data = Buffer.alloc(width * height * 4);
  const samples = luminanceSamples({ data, width, height });
  assert.ok(samples.length <= 4096);
});

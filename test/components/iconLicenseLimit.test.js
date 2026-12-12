const test = require("node:test");
const assert = require("node:assert/strict");
const { readdirSync } = require("node:fs");
const path = require("node:path");

test("the public source contains at most 100 vendored Nucleo icons", () => {
  // The sync script writes one TSX file per glyph. Several app names can share it.
  const directory = path.resolve(__dirname, "../../src/components/icons/nucleo");
  const icons = readdirSync(directory, { recursive: true }).filter((file) => file.endsWith(".tsx"));
  assert.ok(icons.length <= 100, `Found ${icons.length} Nucleo icons. The public limit is 100.`);
});

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  TUTORIALS_ROOT,
  assetsDirName,
  relativeAssetRef,
} = require("../../src/helpers/tutorialAssets.js");

test("tutorial notes mirror under tutorials/", async () => {
  const { buildNotePlacements } = await import("../../src/helpers/notePlacement.js");
  const placements = buildNotePlacements({
    spaces: [{ id: 1, kind: "private", name: "Personal", workspace_id: null }],
    folders: [],
    workspaceNames: {},
  });
  const location = placements.forNote({ folder_id: null, space_id: null, note_type: "tutorial" });
  assert.deepEqual(location.segments, [TUTORIALS_ROOT]);
});

test("assets take <title>-assets beside the note file", () => {
  assert.equal(assetsDirName("Exporting payments CSV"), "Exporting payments CSV-assets");
});

test("asset refs are relative with POSIX separators, so the folder is portable", () => {
  const ref = relativeAssetRef("Exporting payments CSV", "shot-0007.png");
  assert.equal(ref, "Exporting payments CSV-assets/shot-0007.png");
  assert.ok(!ref.includes("\\"));
});

test("a title with path-hostile characters cannot escape the tutorials folder", () => {
  assert.equal(assetsDirName('../../etc/passwd'), "..-..-etc-passwd-assets");
});

test("an empty title falls back to 'tutorial'", () => {
  assert.equal(assetsDirName(""), "tutorial-assets");
  assert.equal(assetsDirName(null), "tutorial-assets");
});

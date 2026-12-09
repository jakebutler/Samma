const test = require("node:test");
const assert = require("node:assert/strict");
const {
  isPersonalMacBuild,
  personalMacUpdateChannel,
  publicMacUpdateChannel,
  resolveMacUpdateChannel,
} = require("../../src/helpers/macUpdateChannel");

test("personal and public mac channels stay distinct per architecture", () => {
  assert.equal(personalMacUpdateChannel("arm64"), "personal-unnotarized-arm64");
  assert.equal(personalMacUpdateChannel("x64"), "personal-unnotarized-x64");
  assert.equal(publicMacUpdateChannel("arm64"), "latest-arm64");
  assert.equal(publicMacUpdateChannel("x64"), "latest-x64");
});

test("resolveMacUpdateChannel follows the PERSONAL-UNNOTARIZED marker only", () => {
  const exists = (target) => String(target).endsWith("PERSONAL-UNNOTARIZED");
  for (const nativeArch of ["arm64", "x64"]) {
    assert.equal(
      resolveMacUpdateChannel({
        nativeArch,
        resourcesPath: "/app/Contents/Resources",
        existsSync: exists,
      }),
      `personal-unnotarized-${nativeArch}`
    );
  }
  assert.equal(
    resolveMacUpdateChannel({
      nativeArch: "x64",
      resourcesPath: "/app/Contents/Resources",
      existsSync: () => false,
    }),
    "latest-x64"
  );
  assert.equal(isPersonalMacBuild("", exists), false);
});

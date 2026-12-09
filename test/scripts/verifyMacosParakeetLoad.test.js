const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const { verifyParakeetHelperLoads } = require("../../scripts/verify-macos-parakeet");

test("skips the dyld smoke check off macOS", () => {
  assert.equal(
    verifyParakeetHelperLoads("/tmp/Samma.app", {
      platform: "linux",
      existsSync: () => true,
      runHelper: () => {
        throw new Error("should not run");
      },
    }),
    null
  );
});

test("fails when dyld refuses libonnxruntime under hardened runtime", () => {
  assert.throws(
    () =>
      verifyParakeetHelperLoads("/tmp/Samma.app", {
        platform: "darwin",
        arch: "arm64",
        existsSync: () => true,
        runHelper: () => ({
          status: 1,
          stdout: "",
          stderr:
            "dyld: Library not loaded: @rpath/libonnxruntime.dylib\n  Reason: different Team IDs\n",
        }),
      }),
    /signing\/entitlements/
  );
});

test("accepts a helper that prints usage", () => {
  const binary = verifyParakeetHelperLoads("/tmp/Samma.app", {
    platform: "darwin",
    arch: "arm64",
    existsSync: (filePath) =>
      filePath ===
      path.join("/tmp/Samma.app", "Contents", "Resources", "bin", "sherpa-onnx-ws-darwin-arm64"),
    runHelper: () => ({
      status: 0,
      stdout: "Automatic speech recognition with sherpa-onnx using websocket.\n\nUsage:\n",
      stderr: "",
    }),
  });
  assert.match(binary, /sherpa-onnx-ws-darwin-arm64$/);
});

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const {
  verifyParakeetHelperLoads,
  resolveHelperArch,
} = require("../../scripts/verify-macos-parakeet");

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

test("accepts the x64 helper name", () => {
  const binary = verifyParakeetHelperLoads("/tmp/Samma.app", {
    platform: "darwin",
    arch: "x64",
    existsSync: (filePath) =>
      filePath ===
      path.join("/tmp/Samma.app", "Contents", "Resources", "bin", "sherpa-onnx-ws-darwin-x64"),
    runHelper: () => ({
      status: 0,
      stdout: "Usage:\n",
      stderr: "",
    }),
  });
  assert.match(binary, /sherpa-onnx-ws-darwin-x64$/);
});

test("prefers the packaged arch over the host when only x64 is present", () => {
  assert.equal(
    resolveHelperArch("/tmp/Samma.app", {
      hostArch: "arm64",
      env: {},
      existsSync: () => true,
      readdirSync: () => ["sherpa-onnx-ws-darwin-x64", "libonnxruntime.dylib"],
    }),
    "x64"
  );
});

test("honors TARGET_ARCH from the environment", () => {
  assert.equal(
    resolveHelperArch("/tmp/Samma.app", {
      hostArch: "arm64",
      env: { TARGET_ARCH: "x64" },
      existsSync: () => true,
      readdirSync: () => ["sherpa-onnx-ws-darwin-arm64", "sherpa-onnx-ws-darwin-x64"],
    }),
    "x64"
  );
});

test("fails when the helper binary is missing", () => {
  assert.throws(
    () =>
      verifyParakeetHelperLoads("/tmp/Samma.app", {
        platform: "darwin",
        arch: "arm64",
        existsSync: () => false,
        runHelper: () => {
          throw new Error("should not run");
        },
      }),
    /Missing Parakeet helper binary/
  );
});

test("fails when the helper prints no usage and reports signal/error", () => {
  assert.throws(
    () =>
      verifyParakeetHelperLoads("/tmp/Samma.app", {
        platform: "darwin",
        arch: "arm64",
        existsSync: () => true,
        runHelper: () => ({
          status: null,
          signal: "SIGKILL",
          error: new Error("spawn EACCES"),
          stdout: "",
          stderr: "",
        }),
      }),
    /signal SIGKILL.*spawn EACCES/
  );
});

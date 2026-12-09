const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("module");
const path = require("path");

test("macSign runs the default signer then re-signs Parakeet helpers before return", async () => {
  const calls = [];
  const originalLoad = Module._load;
  const macSignPath = require.resolve("../../scripts/macSign");
  const helperPath = require.resolve("../../scripts/signMacosParakeetHelpers");
  const codeSignPath = require.resolve("app-builder-lib/out/codeSign/macCodeSign");

  Module._load = function mockLoad(request, parent, isMain) {
    const resolved =
      request.startsWith(".") && parent?.filename
        ? require.resolve(request, { paths: [path.dirname(parent.filename)] })
        : request === "app-builder-lib/out/codeSign/macCodeSign"
          ? codeSignPath
          : request;
    if (resolved === codeSignPath || request === "app-builder-lib/out/codeSign/macCodeSign") {
      return {
        sign: async (configuration) => {
          calls.push(["sign", configuration.app, configuration.identity]);
        },
      };
    }
    if (resolved === helperPath || request === "./signMacosParakeetHelpers") {
      return {
        signMacosParakeetHelpers: (appPath, options) => {
          calls.push(["helpers", appPath, options.identity]);
          return {
            signed: ["/tmp/Samma.app/Contents/Resources/bin/sherpa-onnx-ws-darwin-arm64"],
            identity: options.identity,
            resealed: true,
          };
        },
      };
    }
    return originalLoad(request, parent, isMain);
  };

  try {
    delete require.cache[macSignPath];
    delete require.cache[helperPath];
    const macSign = require("../../scripts/macSign");
    await macSign({ app: "/tmp/Samma.app", identity: "Developer ID Application: Test" });
  } finally {
    Module._load = originalLoad;
    delete require.cache[macSignPath];
  }

  assert.deepEqual(calls, [
    ["sign", "/tmp/Samma.app", "Developer ID Application: Test"],
    ["helpers", "/tmp/Samma.app", "Developer ID Application: Test"],
  ]);
});

const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("module");
const path = require("path");

async function withMacSignMocks({ signImpl, helpersImpl }, run) {
  const calls = [];
  const originalLoad = Module._load;
  const macSignPath = require.resolve("../../scripts/macSign");
  const helperPath = require.resolve("../../scripts/signMacosParakeetHelpers");

  Module._load = function mockLoad(request, parent, isMain) {
    if (request === "app-builder-lib/out/codeSign/macCodeSign") {
      return {
        sign: async (configuration) => {
          calls.push(["sign", configuration.app, configuration.identity]);
          if (signImpl) await signImpl(configuration);
        },
      };
    }
    if (
      request === "./signMacosParakeetHelpers" ||
      (parent?.filename &&
        request.startsWith(".") &&
        require.resolve(request, { paths: [path.dirname(parent.filename)] }) === helperPath)
    ) {
      return {
        signMacosParakeetHelpers: (appPath, options) => {
          const result = helpersImpl
            ? helpersImpl(appPath, options)
            : {
                signed: ["/tmp/Samma.app/Contents/Resources/bin/sherpa-onnx-ws-darwin-arm64"],
                identity: options.identity,
                resealed: true,
              };
          calls.push(["helpers", appPath, options.identity, result.signed.length]);
          return result;
        },
      };
    }
    return originalLoad(request, parent, isMain);
  };

  try {
    delete require.cache[macSignPath];
    delete require.cache[helperPath];
    const macSign = require("../../scripts/macSign");
    await run(macSign, calls);
  } finally {
    Module._load = originalLoad;
    delete require.cache[macSignPath];
  }

  return calls;
}

test("macSign runs the default signer then re-signs Parakeet helpers before return", async () => {
  const calls = await withMacSignMocks({}, async (macSign) => {
    await macSign({ app: "/tmp/Samma.app", identity: "Developer ID Application: Test" });
  });

  assert.deepEqual(calls, [
    ["sign", "/tmp/Samma.app", "Developer ID Application: Test"],
    ["helpers", "/tmp/Samma.app", "Developer ID Application: Test", 1],
  ]);
});

test("macSign uses identity.name when electron-builder passes an identity object", async () => {
  const calls = await withMacSignMocks({}, async (macSign) => {
    await macSign({
      app: "/tmp/Samma.app",
      identity: { name: "Samma Personal", hash: "ABCDEF" },
    });
  });

  assert.equal(calls[1][2], "Samma Personal");
});

test("macSign returns early when no Parakeet helpers are present", async () => {
  const calls = await withMacSignMocks(
    {
      helpersImpl: () => ({ signed: [], identity: "-", resealed: false }),
    },
    async (macSign) => {
      await macSign({ app: "/tmp/Samma.app", identity: "-" });
    }
  );

  assert.deepEqual(calls, [
    ["sign", "/tmp/Samma.app", "-"],
    ["helpers", "/tmp/Samma.app", "-", 0],
  ]);
});

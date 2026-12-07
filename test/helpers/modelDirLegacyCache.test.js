const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const Module = require("node:module");

// getModelsDirForService falls back to the pre-rename cache roots when the
// Samma root has no copy of a model: re-downloading costs bandwidth, so the
// legacy directory only needs to stay readable.
test("modelDirUtils reads models downloaded before the Samma rename from the legacy cache root", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "samma-legacy-cache-"));
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  const originalLoad = Module._load;
  try {
    const home = path.join(tempRoot, "home");
    const legacyDir = path.join(home, ".cache", "openwhispr", "whisper-models");
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, "ggml-base.bin"), "model");

    Object.defineProperty(process, "platform", { value: "darwin" });
    Module._load = function loadWithElectronStub(request, parent, isMain) {
      if (request === "electron") {
        return {
          app: {
            getPath: (name) => (name === "home" ? home : tempRoot),
            isReady: () => true,
          },
        };
      }
      return originalLoad.call(this, request, parent, isMain);
    };
    const resolved = require.resolve("../../src/helpers/modelDirUtils");
    delete require.cache[resolved];
    const utils = require("../../src/helpers/modelDirUtils");

    assert.equal(utils.getModelsDirForService("whisper"), legacyDir);
    assert.equal(
      fs.readFileSync(path.join(legacyDir, "ggml-base.bin"), "utf8"),
      "model",
      "the legacy dir is read, not moved"
    );
  } finally {
    Module._load = originalLoad;
    Object.defineProperty(process, "platform", originalPlatform);
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("modelDirUtils prefers the Samma cache root once a model is downloaded there", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "samma-legacy-cache-"));
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  const originalLoad = Module._load;
  try {
    const home = path.join(tempRoot, "home");
    const newDir = path.join(home, ".cache", "samma", "whisper-models");
    fs.mkdirSync(newDir, { recursive: true });
    fs.writeFileSync(path.join(newDir, "ggml-base.bin"), "model");
    fs.mkdirSync(path.join(home, ".cache", "openwhispr", "whisper-models"), {
      recursive: true,
    });

    Object.defineProperty(process, "platform", { value: "darwin" });
    Module._load = function loadWithElectronStub(request, parent, isMain) {
      if (request === "electron") {
        return {
          app: {
            getPath: (name) => (name === "home" ? home : tempRoot),
            isReady: () => true,
          },
        };
      }
      return originalLoad.call(this, request, parent, isMain);
    };
    const resolved = require.resolve("../../src/helpers/modelDirUtils");
    delete require.cache[resolved];
    const utils = require("../../src/helpers/modelDirUtils");

    assert.equal(utils.getModelsDirForService("whisper"), newDir);
  } finally {
    Module._load = originalLoad;
    Object.defineProperty(process, "platform", originalPlatform);
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

#!/usr/bin/env node
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { verifyPackagedMacosParakeet } = require("./download-sherpa-onnx");

function verifyParakeetHelperLoads(
  appPath,
  {
    platform = process.platform,
    arch = process.arch,
    existsSync = fs.existsSync,
    runHelper = (binary, args) => spawnSync(binary, args, { encoding: "utf8" }),
  } = {}
) {
  if (platform !== "darwin") return null;

  const archSuffix = arch === "arm64" ? "arm64" : "x64";
  const binary = path.join(
    appPath,
    "Contents",
    "Resources",
    "bin",
    `sherpa-onnx-ws-darwin-${archSuffix}`
  );
  if (!existsSync(binary)) {
    throw new Error(`Missing Parakeet helper binary: ${binary}`);
  }

  const result = runHelper(binary, ["--help"]);
  const output = `${result.stderr || ""}${result.stdout || ""}`;
  if (/Library not loaded|different Team IDs|code signature/.test(output)) {
    throw new Error(
      `Parakeet helper failed to load libonnxruntime.dylib (signing/entitlements): ${output
        .trim()
        .split("\n")[0]}`
    );
  }
  if (!/websocket|Usage:/i.test(output)) {
    throw new Error(
      `Parakeet helper did not print usage (exit ${result.status}): ${output.trim().slice(0, 240)}`
    );
  }
  return binary;
}

module.exports = { verifyParakeetHelperLoads };

if (require.main === module) {
  const appPath = process.argv[2];
  if (!appPath) {
    console.error("Usage: node scripts/verify-macos-parakeet.js <Samma.app>");
    process.exitCode = 1;
  } else {
    try {
      const resolved = path.resolve(appPath);
      const result = verifyPackagedMacosParakeet(resolved);
      console.log(
        `Verified Parakeet ONNX Runtime for ${result.architectures.join(", ")} at macOS ${result.minimumVersion}`
      );
      const helper = verifyParakeetHelperLoads(resolved);
      if (helper) console.log(`Verified Parakeet helper loads: ${path.basename(helper)}`);
    } catch (error) {
      console.error(`Parakeet compatibility validation failed: ${error.message}`);
      process.exitCode = 1;
    }
  }
}

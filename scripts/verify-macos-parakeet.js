#!/usr/bin/env node
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { verifyPackagedMacosParakeet } = require("./download-sherpa-onnx");

function normalizeArch(value) {
  if (value === "arm64" || value === "x64") return value;
  if (value === "amd64" || value === "x86_64") return "x64";
  return null;
}

/**
 * Prefer the arch the app actually ships, then TARGET_ARCH (CI matrix), then
 * the host. x64 release legs often run on arm64 macos-latest runners.
 */
function resolveHelperArch(
  appPath,
  {
    arch,
    env = process.env,
    hostArch = process.arch,
    readdirSync = fs.readdirSync,
    existsSync = fs.existsSync,
  } = {}
) {
  const explicit = normalizeArch(arch);
  if (explicit) return explicit;

  const fromEnv = normalizeArch(env.TARGET_ARCH);
  if (fromEnv) return fromEnv;

  const binDir = path.join(appPath, "Contents", "Resources", "bin");
  if (existsSync(binDir)) {
    const names = new Set(readdirSync(binDir));
    const hasArm = names.has("sherpa-onnx-ws-darwin-arm64");
    const hasX64 = names.has("sherpa-onnx-ws-darwin-x64");
    if (hasX64 && !hasArm) return "x64";
    if (hasArm && !hasX64) return "arm64";
  }

  return hostArch === "arm64" ? "arm64" : "x64";
}

function describeHelperFailure(result) {
  const parts = [];
  if (result.status != null) parts.push(`exit ${result.status}`);
  if (result.signal) parts.push(`signal ${result.signal}`);
  if (result.error) parts.push(`error ${result.error.message || result.error}`);
  return parts.length > 0 ? parts.join(", ") : "no status";
}

function verifyParakeetHelperLoads(
  appPath,
  {
    platform = process.platform,
    arch,
    env = process.env,
    hostArch = process.arch,
    existsSync = fs.existsSync,
    readdirSync = fs.readdirSync,
    runHelper = (binary, args) => spawnSync(binary, args, { encoding: "utf8" }),
  } = {}
) {
  if (platform !== "darwin") return null;

  const archSuffix = resolveHelperArch(appPath, {
    arch,
    env,
    hostArch,
    readdirSync,
    existsSync,
  });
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
      `Parakeet helper did not print usage (${describeHelperFailure(result)}): ${output
        .trim()
        .slice(0, 240)}`
    );
  }
  return binary;
}

module.exports = {
  verifyParakeetHelperLoads,
  resolveHelperArch,
  describeHelperFailure,
};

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

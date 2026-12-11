#!/usr/bin/env node
// Re-sign packaged sherpa-onnx helpers so hardened-runtime dyld will load the
// sibling libonnxruntime.dylib. electron-builder registers these Mach-Os for
// signing but does not attach entitlementsInherit to loose Resources/bin
// binaries, so personal/ad-hoc builds fail with "different Team IDs".

const fs = require("fs");
const path = require("path");
const { execFileSync, spawnSync } = require("child_process");

const HELPER_NAME_PATTERN =
  /^sherpa-onnx-(?:online-)?(?:ws|diarize)-darwin-(?:arm64|x64)(?:\.exe)?$/;
const ONNX_RUNTIME_LIBRARY = "libonnxruntime.dylib";

const DEFAULT_HELPER_ENTITLEMENTS = path.join(
  __dirname,
  "..",
  "resources",
  "mac",
  "entitlements.helper.plist"
);
const DEFAULT_APP_ENTITLEMENTS = path.join(
  __dirname,
  "..",
  "resources",
  "mac",
  "entitlements.mac.plist"
);

function listParakeetHelperPaths(binDir, { readdirSync = fs.readdirSync } = {}) {
  if (!fs.existsSync(binDir) && readdirSync === fs.readdirSync) return [];
  const names = readdirSync(binDir);
  const helpers = names
    .filter((name) => HELPER_NAME_PATTERN.test(name))
    .map((name) => path.join(binDir, name));
  if (names.includes(ONNX_RUNTIME_LIBRARY)) {
    helpers.push(path.join(binDir, ONNX_RUNTIME_LIBRARY));
  }
  return helpers.sort();
}

function readSigningAuthority(
  appPath,
  {
    // codesign -dv writes the Authority lines to stderr and exits 0.
    runCodesign = (args) => {
      const result = spawnSync("codesign", args, { encoding: "utf8" });
      return `${result.stderr || ""}${result.stdout || ""}`;
    },
  } = {}
) {
  const output = runCodesign(["-dv", "--verbose=4", appPath]);
  const match = String(output).match(/^Authority=(.+)$/m);
  return match ? match[1].trim() : null;
}

function resolveSigningIdentity(appPath, { env = process.env, readAuthority = readSigningAuthority } = {}) {
  if (env.CSC_NAME) return env.CSC_NAME;
  if (env.CSC_IDENTITY_AUTO_DISCOVERY === "false") return "-";
  return readAuthority(appPath) || "-";
}

function codesignFile(
  filePath,
  { identity, entitlementsPath, timestamp, runCodesign = defaultRunCodesign } = {}
) {
  // Ad-hoc signatures cannot use Apple's timestamp server; release identities must,
  // or notarization rejects the re-sealed app.
  const timestampFlag =
    timestamp !== undefined
      ? `--timestamp=${timestamp}`
      : identity === "-"
        ? "--timestamp=none"
        : "--timestamp";
  const args = ["--force", "--sign", identity, "--options", "runtime", timestampFlag];
  if (entitlementsPath) args.push("--entitlements", entitlementsPath);
  args.push(filePath);
  runCodesign(args);
}

function defaultRunCodesign(args) {
  execFileSync("codesign", args, { stdio: "inherit" });
}

/**
 * Sign sherpa helpers + libonnxruntime with disable-library-validation, then
 * re-seal the .app so the nested code directory stays valid.
 */
function signMacosParakeetHelpers(
  appPath,
  {
    identity,
    helperEntitlementsPath = DEFAULT_HELPER_ENTITLEMENTS,
    appEntitlementsPath = DEFAULT_APP_ENTITLEMENTS,
    resealApp = true,
    runCodesign = defaultRunCodesign,
    readdirSync = fs.readdirSync,
    existsSync = fs.existsSync,
  } = {}
) {
  const binDir = path.join(appPath, "Contents", "Resources", "bin");
  if (!existsSync(binDir)) {
    return { signed: [], identity: null, resealed: false };
  }

  const resolvedIdentity =
    identity || resolveSigningIdentity(appPath, { readAuthority: () => readSigningAuthority(appPath) });
  const signed = listParakeetHelperPaths(binDir, { readdirSync });
  for (const filePath of signed) {
    codesignFile(filePath, {
      identity: resolvedIdentity,
      entitlementsPath: helperEntitlementsPath,
      runCodesign,
    });
  }

  let resealed = false;
  if (resealApp && signed.length > 0 && existsSync(appPath)) {
    codesignFile(appPath, {
      identity: resolvedIdentity,
      entitlementsPath: appEntitlementsPath,
      runCodesign,
    });
    resealed = true;
  }

  return { signed, identity: resolvedIdentity, resealed };
}

module.exports = {
  HELPER_NAME_PATTERN,
  ONNX_RUNTIME_LIBRARY,
  DEFAULT_HELPER_ENTITLEMENTS,
  DEFAULT_APP_ENTITLEMENTS,
  listParakeetHelperPaths,
  readSigningAuthority,
  resolveSigningIdentity,
  codesignFile,
  signMacosParakeetHelpers,
};

if (require.main === module) {
  const appPath = process.argv[2];
  if (!appPath) {
    console.error("Usage: node scripts/signMacosParakeetHelpers.js <Samma.app>");
    process.exitCode = 1;
  } else {
    const result = signMacosParakeetHelpers(path.resolve(appPath));
    console.log(
      `Signed ${result.signed.length} Parakeet helper file(s) as ${result.identity}` +
        (result.resealed ? " and re-sealed the app" : "")
    );
  }
}

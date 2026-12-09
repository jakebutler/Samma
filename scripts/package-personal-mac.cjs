#!/usr/bin/env node
"use strict";

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  PERSONAL_IDENTITY_NAME,
  PERSONAL_OUTPUT_DIR,
  SHIP_IT_RELATIVE,
  applyPersonalPlan,
  assertInspectCodesignArgs,
  assertReadOnlySecurityArgs,
  executePersonalPackaging,
  formatLeafFile,
  helpText,
  packedAppCandidates,
  parseFindIdentity,
  parseLeafFile,
  parsePersonalArgs,
  personalLeafPath,
  personalUpdateInfoFileName,
  splitCertificates,
  certificateFingerprints,
  parseOpensslSha1Fingerprint,
} = require("./lib/personalMacPackaging");

const repoRoot = path.resolve(__dirname, "..");
// electron-builder runs with cwd=repoRoot, so resolve the same absolute output
// for locate/read/apply even when the shell cwd is elsewhere.
const personalOutputDir = path.join(repoRoot, PERSONAL_OUTPUT_DIR);

function resolvePersonalOutputDir(outputDir) {
  if (path.isAbsolute(outputDir)) return outputDir;
  if (outputDir === PERSONAL_OUTPUT_DIR || path.normalize(outputDir) === PERSONAL_OUTPUT_DIR) {
    return personalOutputDir;
  }
  return path.resolve(repoRoot, outputDir);
}

function runSecurity(args) {
  assertReadOnlySecurityArgs(args);
  return spawnSync("/usr/bin/security", args, { encoding: "utf8" });
}

function runCodesign(args) {
  assertInspectCodesignArgs(args);
  const result = spawnSync("/usr/bin/codesign", args, { encoding: "utf8" });
  return {
    status: result.status,
    text: `${result.stdout || ""}${result.stderr || ""}`,
  };
}

function readKeychain() {
  if (process.platform !== "darwin") {
    return { available: false, identities: [], certificates: [] };
  }
  // Omit -v so a self-signed personal leaf is still listed for codesign.
  const listed = runSecurity(["find-identity", "-p", "codesigning"]);
  if (listed.error || listed.status !== 0) {
    return { available: false, identities: [], certificates: [] };
  }
  const identities = parseFindIdentity(listed.stdout);
  const personal = identities.filter((item) => item.name === PERSONAL_IDENTITY_NAME);
  if (personal.length === 0) {
    return { available: true, identities, certificates: [] };
  }
  const dumped = runSecurity(["find-certificate", "-a", "-c", PERSONAL_IDENTITY_NAME, "-p"]);
  const certificates = [];
  if (!dumped.error && dumped.status === 0) {
    for (const pem of splitCertificates(dumped.stdout)) {
      try {
        const fingerprints = certificateFingerprints(pem);
        const sha1 = opensslSha1Fingerprint(pem);
        if (!sha1) {
          process.stderr.write(
            "Could not read the OpenSSL SHA-1 fingerprint of a personal certificate.\n"
          );
          continue;
        }
        certificates.push({ ...fingerprints, sha1 });
      } catch {
        // An unreadable PEM is reported by the packaging decision.
      }
    }
  }
  return { available: true, identities, certificates };
}

// OpenSSL prints the Apple identity fingerprint; avoid Node createHash("sha1").
function opensslSha1Fingerprint(pem) {
  const result = spawnSync("/usr/bin/openssl", ["x509", "-fingerprint", "-sha1", "-noout"], {
    encoding: "utf8",
    input: pem,
  });
  if (result.error || result.status !== 0) return null;
  return parseOpensslSha1Fingerprint(`${result.stdout || ""}${result.stderr || ""}`);
}

function recordedLeaf(file) {
  if (!fs.existsSync(file)) return { status: "absent", sha256: null };
  const sha256 = parseLeafFile(fs.readFileSync(file, "utf8"));
  return sha256 ? { status: "ok", sha256 } : { status: "invalid", sha256: null };
}

function writeLeaf(file, sha256) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, formatLeafFile(sha256), { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  fs.chmodSync(path.dirname(file), 0o700);
}

function locateApp(outputDir, arch) {
  return packedAppCandidates(outputDir, arch).find((candidate) => fs.existsSync(candidate)) || null;
}

function inspectApp(appPath) {
  const shipIt = path.join(appPath, SHIP_IT_RELATIVE);
  if (!fs.existsSync(shipIt)) {
    return {
      shipItPresent: false,
      deepVerifyOk: false,
      appRequirement: "",
      shipItRequirement: "",
      appDisplay: "",
      entitlements: "",
    };
  }
  const deep = runCodesign(["--verify", "--deep", "--strict", "--verbose=2", appPath]);
  const appRequirement = runCodesign(["-d", "-r-", appPath]);
  const shipItRequirement = runCodesign(["-d", "-r-", shipIt]);
  const appDisplay = runCodesign(["-dvv", appPath]);
  let entitlements = runCodesign(["-d", "--entitlements", ":-", "--xml", appPath]);
  if (entitlements.status !== 0) {
    entitlements = runCodesign(["-d", "--entitlements", ":-", appPath]);
  }
  return {
    shipItPresent: true,
    deepVerifyOk: deep.status === 0,
    appRequirement: appRequirement.text,
    shipItRequirement: shipItRequirement.text,
    appDisplay: appDisplay.text,
    entitlements: entitlements.text,
  };
}

function readOutput(outputDir, arch) {
  const names = fs
    .readdirSync(outputDir)
    .filter((name) => fs.statSync(path.join(outputDir, name)).isFile());
  const manifestName = personalUpdateInfoFileName(arch);
  return {
    files: names,
    manifestName,
    yml: fs.readFileSync(path.join(outputDir, manifestName), "utf8"),
  };
}

function build(invocation) {
  const result = spawnSync(invocation.command, invocation.args, {
    cwd: repoRoot,
    env: invocation.env,
    stdio: "inherit",
  });
  if (result.error) {
    process.stderr.write(`${result.error.message}\n`);
    return { status: 1 };
  }
  return { status: Number.isInteger(result.status) ? result.status : 1 };
}

function main() {
  const hostArch = process.arch === "arm64" || process.arch === "x64" ? process.arch : "arm64";
  const parsed = parsePersonalArgs(process.argv.slice(2), hostArch);
  if (parsed.error) {
    process.stderr.write(`${parsed.error}\n`);
    return 2;
  }
  if (parsed.help) {
    process.stdout.write(helpText());
    return 0;
  }
  const leafFile = personalLeafPath(os.homedir());
  const recorded = recordedLeaf(leafFile);
  const keychain = readKeychain();
  const { version } = require(path.join(repoRoot, "package.json"));
  return executePersonalPackaging(
    {
      platform: process.platform,
      arch: parsed.arch,
      keychainAvailable: keychain.available,
      identities: keychain.identities,
      certificates: keychain.certificates,
      recordedLeafStatus: recorded.status,
      recordedLeafSha256: recorded.sha256,
      confirmLeaf: parsed.recordLeaf,
      verifyApp: parsed.verifyApp,
      version,
      leafFile,
      env: process.env,
    },
    withRepoResolvedOutput({
      writeStdout: (text) => process.stdout.write(text),
      writeStderr: (text) => process.stderr.write(text),
      writeLeaf,
      build,
      locateApp,
      inspectApp,
      readOutput,
      applyPlan: applyPersonalPlan,
    })
  );
}

function withRepoResolvedOutput(deps) {
  return {
    ...deps,
    locateApp: (outputDir, arch) => deps.locateApp(resolvePersonalOutputDir(outputDir), arch),
    readOutput: (outputDir, arch) => deps.readOutput(resolvePersonalOutputDir(outputDir), arch),
    applyPlan: (outputDir, plan) => deps.applyPlan(resolvePersonalOutputDir(outputDir), plan),
  };
}

module.exports = {
  personalOutputDir,
  repoRoot,
  resolvePersonalOutputDir,
  withRepoResolvedOutput,
};

if (require.main === module) {
  try {
    process.exitCode = main();
  } catch (error) {
    process.stderr.write(`${error.stack || error.message}\n`);
    process.exitCode = 1;
  }
}

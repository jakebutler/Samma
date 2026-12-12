"use strict";

const { X509Certificate } = require("node:crypto");
const { execFileSync, spawnSync } = require("node:child_process");
const { mkdtempSync, readFileSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const path = require("node:path");
const {
  BUNDLE_ID,
  SHIP_IT_RELATIVE,
  hasHardenedRuntime,
  hasLibraryValidationException,
  parseFindIdentity,
  splitCertificates,
} = require("./personalMacPackaging");

const developerSecrets = [
  "APPLE_CERTIFICATE_BASE64",
  "APPLE_CERTIFICATE_PASSWORD",
  "APPLE_API_KEY_BASE64",
  "APPLE_API_KEY_ID",
  "APPLE_API_ISSUER",
  "APPLE_TEAM_ID",
];
const selfSignedSecrets = [
  "MAC_SELF_SIGNED_CERTIFICATE_BASE64",
  "MAC_SELF_SIGNED_CERTIFICATE_PASSWORD",
];

function signingMode(env) {
  const missing = (names) => names.filter((name) => !env[name]?.trim());
  const apple = missing(developerSecrets);
  if (!apple.length) return "developer-id";
  // A partial Developer ID set is a broken migration or an expired secret, not a choice.
  // Falling back would ship a self-signed build to Developer ID installs, which ShipIt
  // refuses, so those users would silently stop receiving updates.
  if (apple.length < developerSecrets.length) {
    throw new Error(
      `Incomplete Developer ID credentials: missing ${apple.join(", ")}. Set all six or remove them all. Refusing to fall back to self-signed.`
    );
  }
  const self = missing(selfSignedSecrets);
  if (!self.length) return "self-signed";
  throw new Error(
    `No complete macOS signing identity. Developer ID needs ${apple.join(", ")}. Self-signed needs ${self.join(", ")}. Refusing unsigned build.`
  );
}

function readPin(pin = require("../mac-release-signing.json")) {
  if (!/^[a-f0-9]{40}$/i.test(pin.sha1) || !/^[a-f0-9]{64}$/i.test(pin.sha256)) {
    throw new Error(
      "Invalid or placeholder fingerprints in scripts/mac-release-signing.json. Pin the owner's Samma certificate before signing."
    );
  }
  return { sha1: pin.sha1.toUpperCase(), sha256: pin.sha256.toUpperCase() };
}

function checkPin(pin, certificate) {
  // SHA-1 is the codesign selector. Always authenticate the same DER leaf with SHA-256.
  if (
    certificate.fingerprint.replaceAll(":", "") !== pin.sha1 ||
    certificate.fingerprint256.replaceAll(":", "") !== pin.sha256
  ) {
    throw new Error(
      "Samma signing certificate does not match scripts/mac-release-signing.json. Restore the original identity."
    );
  }
}

function verifyKeychain(keychain) {
  const pin = readPin();
  const security = (...args) =>
    execFileSync("/usr/bin/security", [...args, keychain], { encoding: "utf8" });
  // No -v here. A self-signed identity is deliberately outside the trusted list.
  const identities = parseFindIdentity(security("find-identity", "-p", "codesigning"));
  const certs = splitCertificates(security("find-certificate", "-a", "-p"));
  if (
    certs.length !== 1 ||
    identities.length !== 1 ||
    identities[0].name !== "Samma" ||
    identities[0].sha1 !== pin.sha1
  ) {
    throw new Error(
      "Expected only the pinned Samma signing identity and private key in the temporary keychain."
    );
  }
  const cert = new X509Certificate(certs[0]);
  checkPin(pin, cert);
  if (
    cert.ca ||
    cert.subject !== "CN=Samma" ||
    cert.issuer !== cert.subject ||
    !cert.keyUsage?.includes("1.3.6.1.5.5.7.3.3") ||
    !cert.verify(cert.publicKey) ||
    Date.now() < cert.validFromDate ||
    Date.now() >= cert.validToDate
  ) {
    throw new Error("Expected a currently valid self-signed Samma leaf.");
  }
}

// Accept only the stable DR that codesign synthesizes for this leaf. Reject
// weaker alternatives (or), extra cdhash clauses and name-only requirements.
function checkRequirement(text, pin, identifier) {
  const dr = text.match(/^designated => (.+)$/m)?.[1];
  const match = dr?.match(
    /^identifier ("[^"]+"|ShipIt) and certificate leaf = H"([a-fA-F0-9]{40})"$/
  );
  if (
    !match ||
    match[1].replaceAll('"', "") !== identifier ||
    match[2].toUpperCase() !== pin.sha1
  ) {
    throw new Error(
      `Expected stable designated requirement for ${identifier} and the pinned leaf. Got ${dr}`
    );
  }
  return dr;
}

function verifyApp(app) {
  const pin = readPin();
  const codesign = (...args) => {
    const result = spawnSync("/usr/bin/codesign", args, { encoding: "utf8" });
    if (result.status !== 0) throw result.error || new Error(result.stderr);
    return result.stdout + result.stderr;
  };
  codesign("--verify", "--deep", "--strict", app);
  const dir = mkdtempSync(path.join(tmpdir(), "samma-leaf-"));
  try {
    for (const target of [app, path.join(app, SHIP_IT_RELATIVE)]) {
      const prefix = path.join(dir, target === app ? "app" : "shipit");
      const display = codesign("-dvv", "--extract-certificates=" + prefix, target);
      if (!/^Authority=Samma$/m.test(display) || !hasHardenedRuntime(display)) {
        throw new Error(`Expected Samma authority and hardened runtime on ${target}`);
      }
      checkPin(pin, new X509Certificate(readFileSync(prefix + "0")));
      const dr = checkRequirement(
        codesign("-d", "-r-", target),
        pin,
        target === app ? BUNDLE_ID : "ShipIt"
      );
      codesign("--verify", "-R=" + dr, target);
      console.log(`Verified ${target}: ${dr}, SHA-256 ${pin.sha256}`);
    }
    if (!hasLibraryValidationException(codesign("-d", "--entitlements", "-", "--xml", app))) {
      throw new Error("Missing library-validation exception for self-signed app");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

module.exports = { signingMode, readPin, checkPin, checkRequirement, verifyKeychain, verifyApp };

if (require.main === module) {
  const [, , command, arg] = process.argv;
  if (command === "mode") {
    const mode = signingMode(process.env);
    if (mode === "self-signed") readPin();
    console.log(mode);
  } else if (command === "verify" && arg) verifyApp(arg);
  else if (command === "keychain" && arg) verifyKeychain(arg);
  else throw new Error("Expected mode, keychain <path> or verify <app>");
}

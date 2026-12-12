"use strict";

const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const {
  PERSONAL_UPDATE_MARKER,
  personalMacUpdateChannel,
} = require("../../src/helpers/macUpdateChannel");

// ShipIt pins the installed app's leaf certificate, not the certificate name.
// A second certificate with the same common name is rejected (OSStatus -67050).
const PERSONAL_IDENTITY_NAME = "Samma Personal";
const BUNDLE_ID = "com.corvolabs.samma";
const PERSONAL_OUTPUT_DIR = "dist/personal-unnotarized";
const PERSONAL_ARTIFACT_NAME = "Samma-${version}-${arch}-PERSONAL-UNNOTARIZED.${ext}";
const PERSONAL_CONFIG = "electron-builder.personal.js";
const PUBLIC_STABLE_FEEDS = ["latest-arm64-mac.yml", "latest-x64-mac.yml"];
const SHIP_IT_RELATIVE = "Contents/Frameworks/Squirrel.framework/Versions/A/Resources/ShipIt";
const DOC = "docs/personal-mac-packaging.md";

const PERSONAL_OPENSSL_CONFIG = [
  "[ req ]",
  "distinguished_name = req_distinguished_name",
  "x509_extensions = codesign",
  "prompt = no",
  "[ req_distinguished_name ]",
  "CN = Samma Personal",
  "[ codesign ]",
  "extendedKeyUsage = critical,codeSigning",
  "basicConstraints = critical,CA:false",
  "keyUsage = critical,digitalSignature",
].join("\n");

const STRIP_ENV = [
  "CSC_LINK",
  "WIN_CSC_LINK",
  "CSC_KEY_PASSWORD",
  "CSC_INSTALLER_LINK",
  "CSC_INSTALLER_KEY_PASSWORD",
  "APPLE_API_KEY",
  "APPLE_API_KEY_ID",
  "APPLE_API_ISSUER",
  "APPLE_API_KEY_PATH",
  "APPLE_KEY_ID",
  "APPLE_KEYCHAIN",
  "APPLE_KEYCHAIN_PROFILE",
  "APPLE_ID",
  "APPLE_APP_SPECIFIC_PASSWORD",
  "APPLE_TEAM_ID",
];

function personalLeafPath(home) {
  return path.join(home, ".samma", "personal-signing-leaf.sha256");
}

function ownerIdentityCommands() {
  return [
    "# Create the persistent Samma Personal signing identity.",
    "# Run this yourself. npm run package:personal-mac does not run it.",
    "# It writes only under $HOME/.samma and imports that certificate into the login keychain.",
    "# Do not add the certificate as a trusted root.",
    "umask 077",
    'mkdir -p "$HOME/.samma"',
    'chmod 700 "$HOME/.samma"',
    'if [ -e "$HOME/.samma/personal-signing.key" ] || [ -e "$HOME/.samma/personal-signing.crt" ]; then',
    '  echo "Refusing to replace an existing Samma Personal key. Reuse it." >&2',
    "  exit 1",
    "fi",
    "cat > \"$HOME/.samma/personal-signing.cnf\" <<'EOF'",
    PERSONAL_OPENSSL_CONFIG,
    "EOF",
    'chmod 600 "$HOME/.samma/personal-signing.cnf"',
    "/usr/bin/openssl req -x509 -newkey rsa:3072 -sha256 -days 3650 -nodes \\",
    '  -keyout "$HOME/.samma/personal-signing.key" \\',
    '  -out "$HOME/.samma/personal-signing.crt" \\',
    '  -config "$HOME/.samma/personal-signing.cnf"',
    'chmod 600 "$HOME/.samma/personal-signing.key" "$HOME/.samma/personal-signing.crt"',
    "/usr/bin/openssl pkcs12 -export \\",
    '  -inkey "$HOME/.samma/personal-signing.key" \\',
    '  -in "$HOME/.samma/personal-signing.crt" \\',
    '  -out "$HOME/.samma/personal-signing.p12" \\',
    '  -name "Samma Personal"',
    'chmod 600 "$HOME/.samma/personal-signing.p12"',
    'security import "$HOME/.samma/personal-signing.p12" \\',
    '  -k "$HOME/Library/Keychains/login.keychain-db" \\',
    "  -f pkcs12 \\",
    "  -t agg \\",
    "  -T /usr/bin/codesign",
  ].join("\n");
}

function helpText() {
  return [
    "Usage: npm run package:personal-mac -- [--arch arm64|x64] [--record-leaf]",
    "       npm run package:personal-mac -- --verify /absolute/path/to/Samma.app",
    "",
    "Packages a PERSONAL / UNNOTARIZED macOS app with the persistent",
    `${PERSONAL_IDENTITY_NAME} identity. This command does not create a keychain identity.`,
    "",
    `Owner steps: ${DOC}`,
    "",
  ].join("\n");
}

function parsePersonalArgs(argv, defaultArch) {
  let arch = defaultArch;
  let recordLeaf = false;
  let help = false;
  let verifyApp = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--record-leaf") {
      recordLeaf = true;
    } else if (arg === "--arch") {
      arch = argv[i + 1];
      i += 1;
      if (!arch || arch.startsWith("--")) return { error: "Missing architecture after --arch" };
    } else if (arg.startsWith("--arch=")) {
      arch = arg.slice("--arch=".length);
    } else if (arg === "--verify") {
      verifyApp = argv[i + 1];
      i += 1;
      if (!verifyApp || verifyApp.startsWith("--"))
        return { error: "Missing app path after --verify" };
    } else if (arg.startsWith("--verify=")) {
      verifyApp = arg.slice("--verify=".length);
      if (!verifyApp) return { error: "Missing app path after --verify" };
    } else {
      return { error: `Unknown argument: ${arg}` };
    }
  }
  if (!help && arch !== "arm64" && arch !== "x64") {
    return { error: `Architecture must be arm64 or x64. Got: ${arch}` };
  }
  return { arch, recordLeaf, help, verifyApp: verifyApp ? path.resolve(verifyApp) : null };
}

function certificateFingerprints(pem) {
  const body = String(pem)
    .replace(/-----BEGIN CERTIFICATE-----/g, "")
    .replace(/-----END CERTIFICATE-----/g, "")
    .replace(/\s+/g, "");
  const der = Buffer.from(body, "base64");
  if (!body || der.length < 32) {
    throw new Error("Certificate PEM is empty");
  }
  // Durable leaf record uses SHA-256 only. Do not compute SHA-1 with Node
  // crypto here (CodeQL js/weak-cryptographic-algorithm). Pairing with
  // find-identity uses an OpenSSL fingerprint supplied by the CLI.
  return {
    sha256: createHash("sha256").update(der).digest("hex"),
  };
}

// Parses `openssl x509 -fingerprint -sha1 -noout` output so the CLI can attach
// Apple's identity SHA-1 without Node createHash("sha1").
function parseOpensslSha1Fingerprint(text) {
  const match = String(text || "").match(/Fingerprint\s*=\s*([0-9A-Fa-f:]+)/i);
  if (!match) return null;
  const sha1 = match[1].replace(/:/g, "").toUpperCase();
  return /^[0-9A-F]{40}$/.test(sha1) ? sha1 : null;
}

function splitCertificates(text) {
  return (
    String(text || "").match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) || []
  );
}

function parseFindIdentity(stdout) {
  const identities = [];
  for (const line of String(stdout || "").split(/\r?\n/)) {
    const match = line.match(/^\s*\d+\)\s+([0-9A-Fa-f]{40})\s+"([^"]+)"(?:\s+\(.*\))?\s*$/);
    if (!match) continue;
    identities.push({ sha1: match[1].toUpperCase(), name: match[2] });
  }
  return identities;
}

function parseLeafFile(text) {
  const match = String(text || "")
    .trim()
    .match(/^sha256 ([0-9a-f]{64})$/);
  return match ? match[1] : null;
}

function formatLeafFile(sha256) {
  if (!/^[0-9a-f]{64}$/.test(sha256)) {
    throw new Error("Refusing to record a leaf that is not a SHA-256");
  }
  return `sha256 ${sha256}\n`;
}

function assertReadOnlySecurityArgs(args) {
  // Omit -v: self-signed personal leaves are usable for codesign but are not
  // "valid" under Apple trust policy, so -v would hide the only identity we need.
  const identity = ["find-identity", "-p", "codesigning"];
  const certificate = ["find-certificate", "-a", "-c", PERSONAL_IDENTITY_NAME, "-p"];
  const same = (left, right) =>
    left.length === right.length && left.every((item, i) => item === right[i]);
  if (!same(args, identity) && !same(args, certificate)) {
    throw new Error("Refusing to change the keychain");
  }
}

function assertInspectCodesignArgs(args) {
  const forbidden = new Set(["-s", "--sign", "--remove-signature", "--force", "-f"]);
  for (const arg of args) {
    if (forbidden.has(arg) || arg.startsWith("--sign")) {
      throw new Error(`Refusing to sign with codesign (${arg})`);
    }
  }
  if (args[0] !== "--verify" && args[0] !== "-d" && args[0] !== "-dvv") {
    throw new Error("Refusing codesign invocation");
  }
}

/**
 * electron-builder 26 resolves identities with `security find-identity -v -p
 * codesigning`, which lists only trusted certs. The self-signed "Samma Personal"
 * leaf is deliberately untrusted, so findIdentity returns null and a custom
 * mac.sign hook then makes MacTargetHelper skip signing silently. Patch the
 * lookup so the personal leaf SHA-1 still produces an Identity.
 */
function installPersonalFindIdentityFallback(leafSha1, deps) {
  return installSelfSignedIdentityFallback(PERSONAL_IDENTITY_NAME, leafSha1, deps);
}

function installSelfSignedIdentityFallback(name, leafSha1, deps = {}) {
  const leaf = String(leafSha1 || "")
    .replace(/:/g, "")
    .toUpperCase();
  if (!/^[0-9A-F]{40}$/.test(leaf)) {
    throw new Error(`Select the ${name} signing leaf by SHA-1.`);
  }
  const macCodeSign =
    deps.macCodeSign || require("app-builder-lib/out/codeSign/macCodeSign");
  const loadIdentity =
    deps.loadIdentity ||
    (() => require("@electron/osx-sign/dist/cjs/util-identities").Identity);
  const log = deps.log || ((message) => console.log(message));

  if (macCodeSign.findIdentity && macCodeSign.findIdentity.__sammaSelfSignedFallback) {
    return macCodeSign.findIdentity;
  }

  const original = macCodeSign.findIdentity;
  async function findIdentity(certType, qualifier, keychain) {
    const found = await original.call(this, certType, qualifier, keychain);
    if (found || String(qualifier || "").toUpperCase() !== leaf) return found;
    const Identity = loadIdentity();
    log(`find-identity trusted list missed leaf ${leaf}; using ${name} fallback.`);
    return new Identity(name, leaf);
  }
  findIdentity.__sammaSelfSignedFallback = true;
  macCodeSign.findIdentity = findIdentity;
  return findIdentity;
}

function personalElectronBuilderConfig(leafSha1, arch = process.env.SAMMA_PERSONAL_UPDATE_ARCH) {
  const hash = String(leafSha1 || "")
    .replace(/:/g, "")
    .toUpperCase();
  // The hash selects one certificate. The name alone also matches a later
  // certificate issued under the same common name.
  if (!/^[0-9A-F]{40}$/.test(hash)) {
    throw new Error(
      "Personal packaging must select the signing leaf by SHA-1. Run npm run package:personal-mac."
    );
  }
  const channel = personalMacUpdateChannel(arch);
  return {
    extends: "electron-builder.json",
    forceCodeSigning: true,
    directories: { output: PERSONAL_OUTPUT_DIR },
    // Override the public latest-<arch> publish channel so the packaged
    // app-update.yml and runtime updater request personal-unnotarized-<arch>-mac.yml.
    publish: [
      {
        provider: "github",
        owner: "jakebutler",
        repo: "Samma",
        channel,
      },
    ],
    extraResources: [
      {
        from: `resources/personal-unnotarized/${PERSONAL_UPDATE_MARKER}`,
        to: PERSONAL_UPDATE_MARKER,
      },
    ],
    mac: {
      identity: hash,
      // A CLI string of "false" does not disable notarization. This must be boolean false.
      notarize: false,
      hardenedRuntime: true,
      gatekeeperAssess: false,
      artifactName: PERSONAL_ARTIFACT_NAME,
    },
  };
}

function personalBuilderEnv(baseEnv, leafSha1, arch) {
  const env = { ...baseEnv };
  for (const key of STRIP_ENV) delete env[key];
  env.CSC_NAME = PERSONAL_IDENTITY_NAME;
  env.CSC_IDENTITY_AUTO_DISCOVERY = "true";
  env.SAMMA_PERSONAL_LEAF_SHA1 = String(leafSha1).replace(/:/g, "").toUpperCase();
  env.SAMMA_PERSONAL_UPDATE_ARCH = arch === "x64" ? "x64" : "arm64";
  return env;
}

function personalBuilderInvocation({ arch, leafSha1, baseEnv }) {
  return {
    command: "npm",
    args: [
      "run",
      "build:mac",
      "--",
      `--${arch}`,
      "--publish",
      "never",
      "--config",
      PERSONAL_CONFIG,
    ],
    env: personalBuilderEnv(baseEnv || {}, leafSha1, arch),
    outputDir: PERSONAL_OUTPUT_DIR,
  };
}

function isPersonalUnnotarizedName(name) {
  const base = path.basename(name);
  return base.includes("PERSONAL-UNNOTARIZED") || base.startsWith("personal-unnotarized-");
}

function publicStablePublishBlock(assetNames) {
  const names = assetNames.map((name) => path.basename(name));
  const personal = names.filter(isPersonalUnnotarizedName);
  const missing = PUBLIC_STABLE_FEEDS.filter((feed) => !names.includes(feed));
  if (personal.length > 0) {
    return (
      `Personal / unnotarized files cannot be published as a public stable release ` +
      `(${personal.join(", ")}). Both architecture feeds (${PUBLIC_STABLE_FEEDS.join(", ")}) ` +
      `from the public release are required before any public stable publish.`
    );
  }
  if (missing.length > 0) {
    return `Both architecture feeds are required before any public stable publish. Missing: ${missing.join(", ")}.`;
  }
  return null;
}

function readUpdateFileUrls(yml) {
  const urls = [];
  for (const line of String(yml || "").split(/\r?\n/)) {
    const match = line.match(/^\s*(?:-\s*)?url:\s*["']?([^"'\s]+)["']?\s*$/);
    if (match) urls.push(match[1]);
  }
  return urls;
}

function assertPersonalOutputDir(outputDir) {
  const parts = String(outputDir)
    .split(/[\\/]+/)
    .filter(Boolean);
  if (parts.includes("release-assets") || path.basename(outputDir) !== "personal-unnotarized") {
    throw new Error("Personal / unnotarized output must stay in dist/personal-unnotarized");
  }
}

// electron-builder names the update info file from the publish channel:
// personal-unnotarized-<arch> → personal-unnotarized-<arch>-mac.yml (not latest-mac.yml).
function personalUpdateInfoFileName(arch) {
  return `${personalMacUpdateChannel(arch)}-mac.yml`;
}

function planPersonalMacRelease({
  version,
  arch,
  outputDir,
  latestMacYml,
  filesPresent,
  leafSha256,
}) {
  assertPersonalOutputDir(outputDir);
  if (arch !== "arm64" && arch !== "x64") throw new Error(`Invalid update architecture: ${arch}`);
  const base = `Samma-${version}-${arch}-PERSONAL-UNNOTARIZED`;
  const required = [`${base}.dmg`, `${base}.zip`];
  const urls = readUpdateFileUrls(latestMacYml);
  if (urls.slice().sort().join("\n") !== required.slice().sort().join("\n")) {
    throw new Error(
      `Update metadata must list only the labeled DMG and ZIP. Found: ${urls.join(", ") || "none"}`
    );
  }
  const pathMatch = String(latestMacYml).match(/^path:\s*["']?([^"'\s]+)["']?\s*$/m);
  if (!pathMatch || pathMatch[1] !== `${base}.zip`) {
    throw new Error("Update metadata path must be the labeled ZIP");
  }
  const versionMatch = String(latestMacYml).match(/^version:\s*["']?([^"'\s]+)["']?\s*$/m);
  if (!versionMatch || versionMatch[1] !== version) {
    throw new Error("Update metadata version does not match package.json");
  }
  const present = new Set(filesPresent.map((name) => path.basename(name)));
  for (const name of required) {
    if (!present.has(name)) throw new Error(`Missing labeled artifact: ${name}`);
    if (!present.has(`${name}.blockmap`)) throw new Error(`Missing blockmap: ${name}.blockmap`);
  }
  const manifestName = personalUpdateInfoFileName(arch);
  if (PUBLIC_STABLE_FEEDS.includes(manifestName) || manifestName === "latest-mac.yml") {
    throw new Error("Refusing to write a public update feed name");
  }
  if (!present.has(manifestName)) {
    throw new Error(
      `Missing channel update info ${manifestName}. electron-builder writes that name for the personal publish channel.`
    );
  }
  const header = [
    "# PERSONAL / UNNOTARIZED",
    "# Not a public stable feed.",
    "# ShipIt accepts a later build only when this leaf certificate matches.",
    `# Leaf SHA-256: ${leafSha256}`,
    `# Both ${PUBLIC_STABLE_FEEDS.join(" and ")} from the public release`,
    "# are required before any public stable publish.",
    "",
  ].join("\n");
  const publishedNames = [
    ...required.flatMap((name) => [name, `${name}.blockmap`]),
    manifestName,
    "PERSONAL-UNNOTARIZED.txt",
  ];
  const publishBlock = publicStablePublishBlock(publishedNames);
  if (!publishBlock) {
    throw new Error(
      "Refusing to stage personal artifacts that pass the public stable publish check"
    );
  }
  return {
    arch,
    manifestName,
    publishBlock,
    publishedNames,
    // Drop a leftover shared name if an older builder config still wrote it.
    remove: ["latest-mac.yml"],
    writes: [
      { name: manifestName, body: header + latestMacYml },
      {
        name: "PERSONAL-UNNOTARIZED.txt",
        body: personalReleaseBanner({ version, arch, leafSha256 }),
      },
    ],
  };
}

function personalReleaseBanner({ version, arch, leafSha256 }) {
  return [
    "PERSONAL / UNNOTARIZED",
    "",
    `Samma ${version} (${arch})`,
    `Signing leaf SHA-256: ${leafSha256}`,
    "",
    "This build is signed with the owner's self-signed certificate. It is not notarized.",
    "Gatekeeper rejects it until you allow this app. Do not change Gatekeeper for other apps.",
    "",
    "Open Anyway:",
    "1. Try to open this copy of Samma.",
    "2. Go to System Settings → Privacy & Security → Security.",
    "3. If Open is shown, select it, then Open Anyway, and authenticate if prompted.",
    "4. Apple shows that control for about an hour after the attempt.",
    "",
    "Updates require this same leaf. A new certificate, even with the same name,",
    "is rejected by ShipIt (OSStatus -67050). An ad-hoc signed copy cannot take",
    "this identity as an update; install the first personal build by hand.",
    "",
    `This feed is ${personalUpdateInfoFileName(arch)}. The personal app requests that channel.`,
    "Do not upload it as latest-arm64-mac.yml or latest-x64-mac.yml.",
    "Both of those public feeds are required before any public stable publish.",
    "",
    `Owner steps: ${DOC}`,
    "",
  ].join("\n");
}

function applyPersonalPlan(outputDir, plan) {
  assertPersonalOutputDir(outputDir);
  for (const file of plan.writes) {
    if (file.name === "latest-mac.yml" || PUBLIC_STABLE_FEEDS.includes(file.name)) {
      throw new Error(`Refusing to write public feed ${file.name}`);
    }
    const target = path.join(outputDir, file.name);
    if (path.basename(target) !== file.name)
      throw new Error("Refusing to write outside the personal output");
    fs.writeFileSync(target, file.body);
  }
  for (const name of plan.remove) {
    const target = path.join(outputDir, name);
    if (name !== "latest-mac.yml") throw new Error(`Refusing to remove ${name}`);
    if (fs.existsSync(target)) fs.unlinkSync(target);
  }
}

function leafFromDesignatedRequirement(requirement) {
  const match = String(requirement || "").match(/certificate leaf = H"([0-9A-Fa-f]+)"/);
  return match ? match[1].toUpperCase() : null;
}

function hasHardenedRuntime(display) {
  return /flags=0x[0-9a-fA-F]+\([^)\n]*\bruntime\b/.test(String(display || ""));
}

function hasLibraryValidationException(entitlements) {
  return /<key>\s*com\.apple\.security\.cs\.disable-library-validation\s*<\/key>\s*<true\s*\/?>/.test(
    String(entitlements || "")
  );
}

function requirementPinsBundle(requirement, bundleId) {
  const escaped = bundleId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`identifier "${escaped}"(?![A-Za-z0-9.])`).test(String(requirement || ""));
}

function assessPersonalSignature({
  bundleId = BUNDLE_ID,
  expectedLeafSha1,
  appRequirement = "",
  shipItRequirement = "",
  appDisplay = "",
  entitlements = "",
  deepVerifyOk = false,
  shipItPresent = false,
}) {
  const expected = String(expectedLeafSha1 || "")
    .replace(/:/g, "")
    .toUpperCase();
  const errors = [];
  if (!shipItPresent)
    errors.push("ShipIt is not in the bundle, so a later update cannot be installed");
  if (!deepVerifyOk) errors.push("deep strict codesign verification failed");
  if (!requirementPinsBundle(appRequirement, bundleId)) {
    errors.push(`the app requirement does not pin ${bundleId}`);
  }
  const appLeaf = leafFromDesignatedRequirement(appRequirement);
  const shipLeaf = leafFromDesignatedRequirement(shipItRequirement);
  if (!appLeaf || appLeaf !== expected) {
    errors.push("the app is not sealed to the recorded leaf (a matching name is not enough)");
  }
  if (!shipLeaf || shipLeaf !== expected) {
    errors.push("ShipIt is not sealed to the same leaf as the app");
  }
  if (!hasHardenedRuntime(appDisplay)) errors.push("hardened runtime is not enabled");
  if (!hasLibraryValidationException(entitlements)) {
    errors.push("the library-validation exception is missing; a self-signed app needs it to load");
  }
  const team = String(appDisplay).match(/^TeamIdentifier=(.*)$/m);
  if (!team || team[1].trim() !== "not set") {
    errors.push("a personal leaf has no Apple Team ID");
  }
  const authorities = [...String(appDisplay).matchAll(/^Authority=(.*)$/gm)].map((match) =>
    match[1].trim()
  );
  if (authorities.length !== 1 || authorities[0] !== PERSONAL_IDENTITY_NAME) {
    errors.push(`the signature authority must be only ${PERSONAL_IDENTITY_NAME}`);
  }
  const ok = errors.length === 0;
  const message = ok
    ? ""
    : [
        "PERSONAL / UNNOTARIZED signature check failed.",
        ...errors.map((error) => `- ${error}`),
        "Gatekeeper's rejection of an unnotarized app is separate, and is not fixed by weakening it.",
        "",
      ].join("\n");
  return { ok, errors, message, gatekeeper: "expected-reject" };
}

function packedAppCandidates(outputDir, arch) {
  const dirs = arch === "arm64" ? ["mac-arm64", "mac"] : ["mac-x64", "mac"];
  return dirs.map((dir) => path.join(outputDir, dir, "Samma.app"));
}

function stop(exitCode, message) {
  return { action: "stop", exitCode, message: message.endsWith("\n") ? message : `${message}\n` };
}

function missingIdentityMessage(arch) {
  return [
    `Personal macOS packaging needs a persistent "${PERSONAL_IDENTITY_NAME}" code-signing identity.`,
    "This command does not create a keychain identity.",
    "",
    "Run the commands below yourself. openssl asks for a PKCS#12 password;",
    "security import asks for that same password. Do not put the password in the command.",
    "When the first build signs, allow codesign to use the key and choose Always Allow.",
    "",
    "Then record that leaf and package:",
    `  npm run package:personal-mac -- --arch ${arch} --record-leaf`,
    "",
    "Keep the key. A new certificate, even with the same name, is a different leaf.",
    "ShipIt rejects that update (OSStatus -67050).",
    "",
    `Owner steps: ${DOC}`,
    "",
    ownerIdentityCommands(),
    "",
  ].join("\n");
}

function decidePersonalPackaging(input) {
  const arch = input.arch;
  if (arch !== "arm64" && arch !== "x64") {
    return stop(2, `Architecture must be arm64 or x64. Got: ${arch}`);
  }
  if (input.recordedLeafStatus === "invalid") {
    return stop(
      1,
      [
        `${input.leafFile || personalLeafPath("~")} is not a SHA-256 leaf record.`,
        "Refusing to replace it. Packaging did not start.",
        "ShipIt accepts an update only from the original leaf (OSStatus -67050).",
      ].join("\n")
    );
  }
  if (input.platform !== "darwin") {
    return stop(
      2,
      ["Personal macOS packaging runs on the owner's Mac.", "", missingIdentityMessage(arch)].join(
        "\n"
      )
    );
  }
  if (input.keychainAvailable === false) {
    return stop(
      2,
      [
        "The code-signing identities could not be read. This command does not create a keychain identity.",
        "",
        missingIdentityMessage(arch),
      ].join("\n")
    );
  }
  const identities = (input.identities || []).filter(
    (item) => item.name === PERSONAL_IDENTITY_NAME
  );
  if (identities.length === 0) return stop(2, missingIdentityMessage(arch));
  if (identities.length > 1) {
    return stop(
      2,
      [
        `More than one "${PERSONAL_IDENTITY_NAME}" code-signing identity is in the keychain.`,
        "ShipIt can pin only one leaf. This command will not delete a keychain identity.",
        "Keep the identity that signed the installed app and remove the other in Keychain Access.",
      ].join("\n")
    );
  }
  const identity = identities[0];
  if (!identity.sha1 || identity.name === "-") {
    return stop(
      2,
      "Refusing an ad-hoc identity. ShipIt will not move an ad-hoc app onto a new certificate."
    );
  }
  const certificates = input.certificates || [];
  const matches = [];
  const seen = new Set();
  for (const item of certificates) {
    // Require the PEM's OpenSSL SHA-1 fingerprint to match find-identity so a
    // same-name leftover certificate cannot pair with the wrong leaf.
    if (String(item.sha1 || "").toUpperCase() !== identity.sha1) continue;
    const sha256 = String(item.sha256 || "").toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(sha256) || seen.has(sha256)) continue;
    seen.add(sha256);
    matches.push(item);
  }
  if (matches.length !== 1) {
    const reason =
      matches.length === 0
        ? `"${PERSONAL_IDENTITY_NAME}" is in the keychain, but its certificate could not be read.`
        : `More than one certificate is attached to the "${PERSONAL_IDENTITY_NAME}" leaf.`;
    return stop(2, [reason, "This command will not create or replace an identity."].join("\n"));
  }
  // find-identity SHA-1 selects codesign; PEM SHA-256 is the durable leaf record.
  const cert = {
    sha1: identity.sha1,
    sha256: String(matches[0].sha256 || "").toLowerCase(),
  };
  if (!/^[0-9a-f]{64}$/.test(cert.sha256)) {
    return stop(
      2,
      "The personal certificate did not yield a SHA-256 leaf. Packaging did not start."
    );
  }
  const recorded =
    input.recordedLeafStatus === "ok" ? String(input.recordedLeafSha256 || "").toLowerCase() : null;
  if (recorded && recorded !== cert.sha256) {
    return stop(
      1,
      [
        "The keychain identity is not the recorded personal leaf.",
        `Recorded SHA-256: ${recorded}`,
        `Current SHA-256:  ${cert.sha256}`,
        "",
        "Refusing to package. ShipIt rejects a different leaf (OSStatus -67050),",
        "including a new certificate with the same name.",
        "Keep ~/.samma/personal-signing.key. This command will not replace it.",
      ].join("\n")
    );
  }
  if (!recorded && input.verifyApp) {
    return stop(
      2,
      [
        "Record the leaf by packaging once with --record-leaf before verifying an app.",
        "This command will not record a leaf during --verify.",
      ].join("\n")
    );
  }
  if (!recorded && !input.confirmLeaf) {
    return stop(
      2,
      [
        `Found the "${PERSONAL_IDENTITY_NAME}" identity.`,
        `Leaf SHA-256: ${cert.sha256}`,
        `Leaf SHA-1:   ${cert.sha1}`,
        "",
        "ShipIt accepts an update only when the leaf matches the installed app.",
        "Pass --record-leaf to record this leaf and package.",
        "This command will not record it until you do.",
        "",
        `  npm run package:personal-mac -- --arch ${arch} --record-leaf`,
        "",
        `Owner steps: ${DOC}`,
      ].join("\n")
    );
  }
  if (input.verifyApp) {
    if (
      !String(input.verifyApp).endsWith(`${path.sep}Samma.app`) &&
      !String(input.verifyApp).endsWith("/Samma.app")
    ) {
      return stop(2, "Pass the path to a Samma.app bundle.");
    }
    return {
      action: "verify",
      exitCode: 0,
      arch,
      leafSha1: cert.sha1,
      leafSha256: cert.sha256,
      appPath: input.verifyApp,
    };
  }
  return {
    action: "sign",
    exitCode: 0,
    arch,
    recordLeaf: !recorded,
    leafSha1: cert.sha1,
    leafSha256: cert.sha256,
    outputDir: PERSONAL_OUTPUT_DIR,
    invocation: personalBuilderInvocation({ arch, leafSha1: cert.sha1, baseEnv: input.env || {} }),
  };
}

function successMessage(decision, plan) {
  return [
    "PERSONAL / UNNOTARIZED build written.",
    `Leaf SHA-256: ${decision.leafSha256}`,
    `Feed: ${decision.outputDir}/${plan.manifestName}`,
    "Gatekeeper will reject this app until you Open Anyway. See docs/personal-mac-packaging.md.",
    "Do not upload this feed as latest-arm64-mac.yml or latest-x64-mac.yml.",
    "Both public architecture feeds are required before any public stable publish.",
    "",
  ].join("\n");
}

/** Packaged installers that look installable even when the .app failed its signature check. */
function isRemovablePersonalArtifact(name) {
  return (
    /\.dmg$/i.test(name) ||
    /\.zip$/i.test(name) ||
    /\.blockmap$/i.test(name) ||
    /PERSONAL-UNNOTARIZED\.txt$/i.test(name) ||
    /^personal-unnotarized-.*-mac\.yml$/i.test(name) ||
    /^latest-.*-mac\.yml$/i.test(name)
  );
}

/**
 * Delete DMG/zip/blockmap/feed artifacts after a failed signature check.
 * Keeps .app directories for inspection.
 */
function removeFailedPersonalArtifacts(outputDir, deps = {}) {
  const list = deps.readdirSync || ((dir) => fs.readdirSync(dir));
  const stat = deps.statSync || ((target) => fs.statSync(target));
  const remove = deps.rmSync || ((target) => fs.rmSync(target, { force: true }));
  const removed = [];
  if (!outputDir || !fs.existsSync(outputDir)) return removed;
  for (const name of list(outputDir)) {
    const full = path.join(outputDir, name);
    let info;
    try {
      info = stat(full);
    } catch {
      continue;
    }
    if (info.isDirectory()) continue;
    if (!isRemovablePersonalArtifact(name)) continue;
    remove(full);
    removed.push(name);
  }
  return removed;
}

function executePersonalPackaging(input, deps) {
  const decision = decidePersonalPackaging(input);
  if (decision.action === "stop") {
    deps.writeStdout(decision.message);
    return decision.exitCode;
  }
  if (decision.action === "verify") {
    const assessment = assessPersonalSignature({
      expectedLeafSha1: decision.leafSha1,
      ...deps.inspectApp(decision.appPath),
    });
    if (!assessment.ok) {
      deps.writeStderr(assessment.message);
      return 1;
    }
    deps.writeStdout(
      `PERSONAL / UNNOTARIZED signature matches leaf ${decision.leafSha256}.\nGatekeeper is still expected to reject this unnotarized app.\n`
    );
    return 0;
  }
  if (decision.recordLeaf) deps.writeLeaf(input.leafFile, decision.leafSha256);
  const built = deps.build(decision.invocation);
  if (!built || built.status !== 0)
    return built && Number.isInteger(built.status) ? built.status || 1 : 1;
  const appPath = deps.locateApp(decision.outputDir, decision.arch);
  if (!appPath) {
    deps.writeStderr("Personal build finished without a Samma.app bundle.\n");
    return 1;
  }
  const assessment = assessPersonalSignature({
    expectedLeafSha1: decision.leafSha1,
    ...deps.inspectApp(appPath),
  });
  if (!assessment.ok) {
    const removed = (deps.removeFailedArtifacts || removeFailedPersonalArtifacts)(
      decision.outputDir,
    );
    deps.writeStderr(assessment.message);
    if (removed.length) {
      deps.writeStderr(
        `Removed unpackaged artifacts that would look installable (${removed.join(", ")}). Kept the .app for inspection.\n`,
      );
    }
    return 1;
  }
  const output = deps.readOutput(decision.outputDir, decision.arch);
  const plan = planPersonalMacRelease({
    version: input.version,
    arch: decision.arch,
    outputDir: decision.outputDir,
    latestMacYml: output.yml,
    filesPresent: output.files,
    leafSha256: decision.leafSha256,
  });
  deps.applyPlan(decision.outputDir, plan);
  deps.writeStdout(successMessage(decision, plan));
  return 0;
}

module.exports = {
  BUNDLE_ID,
  DOC,
  PERSONAL_ARTIFACT_NAME,
  PERSONAL_CONFIG,
  PERSONAL_IDENTITY_NAME,
  PERSONAL_OPENSSL_CONFIG,
  PERSONAL_OUTPUT_DIR,
  PERSONAL_UPDATE_MARKER,
  PUBLIC_STABLE_FEEDS,
  SHIP_IT_RELATIVE,
  personalMacUpdateChannel,
  personalUpdateInfoFileName,
  applyPersonalPlan,
  assertInspectCodesignArgs,
  assertReadOnlySecurityArgs,
  assessPersonalSignature,
  certificateFingerprints,
  parseOpensslSha1Fingerprint,
  decidePersonalPackaging,
  executePersonalPackaging,
  formatLeafFile,
  hasHardenedRuntime,
  hasLibraryValidationException,
  helpText,
  leafFromDesignatedRequirement,
  ownerIdentityCommands,
  packedAppCandidates,
  parseFindIdentity,
  parseLeafFile,
  parsePersonalArgs,
  personalBuilderEnv,
  personalBuilderInvocation,
  personalElectronBuilderConfig,
  installPersonalFindIdentityFallback,
  installSelfSignedIdentityFallback,
  isRemovablePersonalArtifact,
  removeFailedPersonalArtifacts,
  personalLeafPath,
  personalReleaseBanner,
  planPersonalMacRelease,
  publicStablePublishBlock,
  readUpdateFileUrls,
  splitCertificates,
};

const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const builder = require("../../electron-builder.json");
const { version } = require("../../package.json");
const policy = require("../../scripts/lib/personalMacPackaging");

const cli = require.resolve("../../scripts/package-personal-mac.cjs");
const leafSha1 = "A".repeat(40);
const leafSha256 = "b".repeat(64);

function identity(overrides = {}) {
  return {
    platform: "darwin",
    arch: "arm64",
    keychainAvailable: true,
    identities: [{ name: policy.PERSONAL_IDENTITY_NAME, sha1: leafSha1 }],
    certificates: [{ sha1: leafSha1, sha256: leafSha256 }],
    recordedLeafStatus: "absent",
    recordedLeafSha256: null,
    confirmLeaf: false,
    version,
    leafFile: path.join(os.tmpdir(), "personal-signing-leaf.sha256"),
    env: {
      PATH: "/usr/bin",
      CSC_LINK: "secret.p12",
      CSC_NAME: "Developer ID Application: Example",
      APPLE_API_KEY: "secret-key",
      APPLE_API_KEY_ID: "secret-id",
      APPLE_API_ISSUER: "secret-issuer",
      APPLE_TEAM_ID: "TEAMID1234",
    },
    ...overrides,
  };
}

function signatureFixture(overrides = {}) {
  const leaf = overrides.leaf || leafSha1;
  return {
    shipItPresent: true,
    deepVerifyOk: true,
    appRequirement: `designated => identifier "com.corvolabs.samma" and certificate leaf = H"${leaf}"`,
    shipItRequirement: `designated => identifier "com.corvolabs.samma.ShipIt" and certificate leaf = H"${leaf}"`,
    appDisplay: [
      "Authority=Samma Personal",
      "TeamIdentifier=not set",
      "CodeDirectory v=20500 size=123 flags=0x10000(runtime) hashes=1",
    ].join("\n"),
    entitlements: "<key>com.apple.security.cs.disable-library-validation</key><true/>",
    ...overrides,
  };
}

function labeledYml(arch = "arm64") {
  const base = `Samma-${version}-${arch}-PERSONAL-UNNOTARIZED`;
  return [
    `version: ${version}`,
    "files:",
    `  - url: ${base}.zip`,
    "    sha512: abc",
    "    size: 1",
    `  - url: ${base}.dmg`,
    "    sha512: def",
    "    size: 2",
    `path: ${base}.zip`,
    "sha512: abc",
    "",
  ].join("\n");
}

function labeledFiles(arch = "arm64") {
  const base = `Samma-${version}-${arch}-PERSONAL-UNNOTARIZED`;
  return [
    `${base}.dmg`,
    `${base}.zip`,
    `${base}.dmg.blockmap`,
    `${base}.zip.blockmap`,
    policy.personalUpdateInfoFileName(arch),
  ];
}

test("owner commands create one reusable leaf and do not weaken trust", () => {
  const commands = policy.ownerIdentityCommands();
  assert.match(commands, /npm run package:personal-mac does not run it/);
  assert.match(commands, /rsa:3072/);
  assert.match(commands, /Refusing to replace an existing Samma Personal key/);
  assert.match(commands, /CN = Samma Personal/);
  assert.match(commands, /extendedKeyUsage = critical,codeSigning/);
  assert.match(commands, /security import/);
  assert.match(commands, /-T \/usr\/bin\/codesign/);
  assert.doesNotMatch(commands, /-passout/);
  assert.doesNotMatch(commands, /add-trusted-cert/);
  assert.doesNotMatch(commands, /create-keychain/);
  assert.doesNotMatch(commands, /master-disable/);
  assert.doesNotMatch(commands, /(^|\s)-A(\s|$)/m);
  assert.equal(commands.includes(policy.PERSONAL_OPENSSL_CONFIG), true);
});

test("documented commands are the commands the packager prints", () => {
  const doc = fs.readFileSync(path.join(__dirname, "../../docs/personal-mac-packaging.md"), "utf8");
  assert.equal(doc.includes(policy.ownerIdentityCommands()), true);
  assert.match(doc, /Open Anyway/);
  assert.match(doc, /System Settings → Privacy & Security → Security/);
  assert.match(doc, /OSStatus -67050/);
  assert.match(
    doc,
    /`personal-unnotarized-<arch>-mac\.yml`, not the public `latest-<arch>-mac\.yml`/
  );
  assert.match(
    doc,
    /Upload the labeled DMG, ZIP, both blockmaps, and\n`personal-unnotarized-<arch>-mac\.yml` as _additional_ assets/
  );
  assert.match(
    doc,
    /Re-run only the\n`security import` command against the existing `~\/\.samma\/personal-signing\.p12`/
  );
  assert.match(doc, /-t agg/);
  assert.match(
    doc,
    /Both architecture feeds\nhave to be present before that release is published/i
  );
  assert.equal(policy.personalUpdateInfoFileName("arm64"), "personal-unnotarized-arm64-mac.yml");
  assert.equal(policy.personalUpdateInfoFileName("x64"), "personal-unnotarized-x64-mac.yml");
  assert.doesNotMatch(doc, /master-disable/);
  assert.doesNotMatch(doc, /add-trusted-cert/);
});

test("the openssl config is a code-signing certificate, not a trusted root", (t) => {
  const openssl =
    process.platform === "win32"
      ? "openssl"
      : fs.existsSync("/usr/bin/openssl")
        ? "/usr/bin/openssl"
        : "openssl";
  const probe = spawnSync(openssl, ["version"], { encoding: "utf8" });
  if (probe.error || probe.status !== 0) {
    t.skip("OpenSSL is unavailable on this host");
    return;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "samma-personal-cnf-"));
  try {
    const cnf = path.join(tmp, "personal-signing.cnf");
    const crt = path.join(tmp, "personal-signing.crt");
    const key = path.join(tmp, "personal-signing.key");
    fs.writeFileSync(cnf, policy.PERSONAL_OPENSSL_CONFIG);
    const created = spawnSync(
      openssl,
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-sha256",
        "-days",
        "1",
        "-nodes",
        "-keyout",
        key,
        "-out",
        crt,
        "-config",
        cnf,
      ],
      { encoding: "utf8" }
    );
    assert.equal(created.status, 0, created.stderr);
    const text = spawnSync(openssl, ["x509", "-in", crt, "-noout", "-text"], {
      encoding: "utf8",
    });
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout, /CN=Samma Personal/);
    assert.match(text.stdout, /Code Signing/);
    assert.match(text.stdout, /CA:FALSE/);
    assert.match(text.stdout, /Digital Signature/);
    const fingerprints = policy.certificateFingerprints(fs.readFileSync(crt, "utf8"));
    assert.match(fingerprints.sha256, /^[0-9a-f]{64}$/);
    assert.equal(fingerprints.sha1, undefined);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("public signing config stays notarized and personal config pins one leaf", () => {
  assert.equal(builder.mac.notarize, true);
  assert.equal(builder.mac.hardenedRuntime, true);
  assert.equal(builder.mac.gatekeeperAssess, false);
  assert.equal(builder.appId, policy.BUNDLE_ID);
  assert.equal(builder.mac.identity, undefined);
  const entitlements = fs.readFileSync(
    path.join(__dirname, "../../resources/mac/entitlements.mac.plist"),
    "utf8"
  );
  assert.match(entitlements, /com\.apple\.security\.cs\.disable-library-validation/);
  const workflow = fs.readFileSync(
    path.join(__dirname, "../../.github/workflows/release.yml"),
    "utf8"
  );
  assert.match(workflow, /arch: \[x64, arm64\]/);
  assert.match(workflow, /latest-\$arch-mac\.yml/);
  const releaseVerify = fs.readFileSync(
    path.join(__dirname, "../../scripts/verify-macos-release.sh"),
    "utf8"
  );
  assert.match(releaseVerify, /APPLE_TEAM_ID/);
  assert.match(releaseVerify, /stapler validate/);
  const stage = fs.readFileSync(
    path.join(__dirname, "../../scripts/stage-macos-update.cjs"),
    "utf8"
  );
  assert.match(stage, /latest-\$\{arch\}-mac\.yml/);

  const hash = "ab".repeat(20);
  const personal = policy.personalElectronBuilderConfig(hash, "arm64");
  assert.equal(personal.mac.notarize, false);
  assert.equal(typeof personal.mac.notarize, "boolean");
  assert.equal(personal.mac.gatekeeperAssess, false);
  assert.equal(personal.mac.hardenedRuntime, true);
  assert.equal(personal.forceCodeSigning, true);
  assert.equal(personal.mac.identity, hash.toUpperCase());
  assert.equal(personal.directories.output, "dist/personal-unnotarized");
  assert.equal(personal.extends, "electron-builder.json");
  assert.equal(personal.mac.entitlements, undefined);
  assert.match(personal.mac.artifactName, /PERSONAL-UNNOTARIZED/);
  assert.equal(personal.publish[0].channel, "personal-unnotarized-arm64");
  assert.equal(personal.publish[0].owner, "jakebutler");
  assert.equal(personal.publish[0].repo, "Samma");
  assert.equal(
    personal.extraResources[0].to,
    policy.PERSONAL_UPDATE_MARKER || "PERSONAL-UNNOTARIZED"
  );
  assert.throws(() => policy.personalElectronBuilderConfig("-"), /SHA-1/);
  assert.throws(() => policy.personalElectronBuilderConfig("Samma Personal"), /SHA-1/);
  const factory = require("../../electron-builder.personal.js");
  assert.equal(typeof factory, "function");
  const previousLeaf = process.env.SAMMA_PERSONAL_LEAF_SHA1;
  const previousArch = process.env.SAMMA_PERSONAL_UPDATE_ARCH;
  delete process.env.SAMMA_PERSONAL_LEAF_SHA1;
  delete process.env.SAMMA_PERSONAL_UPDATE_ARCH;
  try {
    assert.throws(() => factory(), /SHA-1/);
  } finally {
    if (previousLeaf === undefined) delete process.env.SAMMA_PERSONAL_LEAF_SHA1;
    else process.env.SAMMA_PERSONAL_LEAF_SHA1 = previousLeaf;
    if (previousArch === undefined) delete process.env.SAMMA_PERSONAL_UPDATE_ARCH;
    else process.env.SAMMA_PERSONAL_UPDATE_ARCH = previousArch;
  }
});

test("a missing or ad-hoc identity stops before any keychain change", () => {
  const missing = policy.decidePersonalPackaging(identity({ identities: [], certificates: [] }));
  assert.equal(missing.action, "stop");
  assert.equal(missing.exitCode, 2);
  assert.match(missing.message, /does not create a keychain identity/);
  assert.match(missing.message, /security import/);
  assert.match(missing.message, /OSStatus -67050/);

  const adhoc = policy.decidePersonalPackaging(
    identity({
      identities: [{ name: "-", sha1: leafSha1 }],
      certificates: [],
    })
  );
  assert.equal(adhoc.action, "stop");
  assert.match(adhoc.message, /security import/);

  const developer = policy.decidePersonalPackaging(
    identity({
      identities: [
        { name: "Developer ID Application: Example (TEAMID1234)", sha1: "C".repeat(40) },
      ],
      certificates: [],
    })
  );
  assert.equal(developer.action, "stop");
  assert.match(developer.message, /Samma Personal/);
});

test("the leaf must be confirmed once and then reused exactly", () => {
  const found = policy.decidePersonalPackaging(identity());
  assert.equal(found.action, "stop");
  assert.equal(found.exitCode, 2);
  assert.match(found.message, new RegExp(leafSha256));
  assert.match(found.message, /--record-leaf/);
  assert.doesNotMatch(found.message, /security import/);

  const recorded = policy.decidePersonalPackaging(
    identity({ confirmLeaf: true, recordedLeafStatus: "ok", recordedLeafSha256: leafSha256 })
  );
  assert.equal(recorded.action, "sign");
  assert.equal(recorded.recordLeaf, false);
  assert.equal(recorded.invocation.env.SAMMA_PERSONAL_LEAF_SHA1, leafSha1);
  assert.equal(recorded.invocation.env.CSC_NAME, "Samma Personal");
  assert.equal(recorded.invocation.env.CSC_LINK, undefined);
  assert.equal(recorded.invocation.env.APPLE_API_KEY, undefined);
  assert.equal(recorded.invocation.env.APPLE_TEAM_ID, undefined);
  assert.equal(recorded.invocation.env.CSC_NAME === "Developer ID Application: Example", false);
  assert.deepEqual(recorded.invocation.args.slice(0, 4), ["run", "build:mac", "--", "--arm64"]);
  assert.equal(recorded.invocation.args.includes("never"), true);
  assert.equal(recorded.invocation.args.includes("electron-builder.personal.js"), true);
  assert.equal(
    recorded.invocation.args.some((arg) => arg.includes("notarize")),
    false
  );
  assert.equal(recorded.invocation.outputDir, "dist/personal-unnotarized");

  const first = policy.decidePersonalPackaging(identity({ confirmLeaf: true }));
  assert.equal(first.action, "sign");
  assert.equal(first.recordLeaf, true);

  const replaced = policy.decidePersonalPackaging(
    identity({
      confirmLeaf: true,
      recordedLeafStatus: "ok",
      recordedLeafSha256: "c".repeat(64),
    })
  );
  assert.equal(replaced.action, "stop");
  assert.equal(replaced.exitCode, 1);
  assert.match(replaced.message, /OSStatus -67050/);
  assert.match(replaced.message, /will not replace it/);

  const duplicates = policy.decidePersonalPackaging(
    identity({
      identities: [
        { name: "Samma Personal", sha1: leafSha1 },
        { name: "Samma Personal", sha1: "D".repeat(40) },
      ],
    })
  );
  assert.equal(duplicates.action, "stop");
  assert.match(duplicates.message, /will not delete a keychain identity/);

  const mismatchedLeaf = policy.decidePersonalPackaging(
    identity({
      certificates: [{ sha1: "E".repeat(40), sha256: leafSha256 }],
    })
  );
  assert.equal(mismatchedLeaf.action, "stop");
  assert.match(mismatchedLeaf.message, /certificate could not be read/);

  const otherSha256 = "d".repeat(64);
  const paired = policy.decidePersonalPackaging(
    identity({
      confirmLeaf: true,
      certificates: [
        { sha1: "E".repeat(40), sha256: otherSha256 },
        { sha1: leafSha1, sha256: leafSha256 },
      ],
    })
  );
  assert.equal(paired.action, "sign");
  assert.equal(paired.leafSha1, leafSha1);
  assert.equal(paired.leafSha256, leafSha256);

  const invalid = policy.decidePersonalPackaging(identity({ recordedLeafStatus: "invalid" }));
  assert.equal(invalid.exitCode, 1);
  assert.match(invalid.message, /Refusing to replace it/);
  assert.doesNotMatch(invalid.message, /security import/);
});

test("openssl SHA-1 fingerprint parsing matches find-identity hashes", () => {
  assert.equal(
    policy.parseOpensslSha1Fingerprint(`SHA1 Fingerprint=${leafSha1.match(/.{2}/g).join(":")}\n`),
    leafSha1
  );
  assert.equal(policy.parseOpensslSha1Fingerprint("SHA1 Fingerprint=not-a-hash\n"), null);
  assert.equal(policy.parseOpensslSha1Fingerprint(""), null);
});

test("verification reads a bundle and does not record a new leaf", () => {
  const absent = policy.decidePersonalPackaging(identity({ verifyApp: "/Applications/Samma.app" }));
  assert.equal(absent.action, "stop");
  assert.match(absent.message, /will not record a leaf during --verify/);

  const ready = policy.decidePersonalPackaging(
    identity({
      verifyApp: "/Applications/Samma.app",
      recordedLeafStatus: "ok",
      recordedLeafSha256: leafSha256,
      confirmLeaf: true,
    })
  );
  assert.equal(ready.action, "verify");
  assert.equal(ready.invocation, undefined);
  assert.equal(
    policy.decidePersonalPackaging(identity({ verifyApp: "/tmp/Other.app" })).action,
    "stop"
  );
});

test("signature checks pin the leaf, ShipIt, and the library-validation exception", () => {
  const good = policy.assessPersonalSignature({
    expectedLeafSha1: leafSha1,
    ...signatureFixture(),
  });
  assert.equal(good.ok, true);
  assert.equal(good.gatekeeper, "expected-reject");

  const otherLeaf = policy.assessPersonalSignature({
    expectedLeafSha1: leafSha1,
    ...signatureFixture({
      appRequirement:
        'designated => identifier "com.corvolabs.samma" and certificate leaf[subject.CN] = "Samma Personal"',
    }),
  });
  assert.equal(otherLeaf.ok, false);
  assert.match(otherLeaf.message, /matching name is not enough/);

  const shipIt = policy.assessPersonalSignature({
    expectedLeafSha1: leafSha1,
    ...signatureFixture({
      shipItRequirement: `designated => identifier "shipit" and certificate leaf = H"${"E".repeat(40)}"`,
    }),
  });
  assert.equal(shipIt.ok, false);
  assert.match(shipIt.message, /ShipIt/);

  const runtime = policy.assessPersonalSignature({
    expectedLeafSha1: leafSha1,
    ...signatureFixture({
      appDisplay: "Authority=Samma Personal\nTeamIdentifier=not set\nflags=0x0(none)\n",
    }),
  });
  assert.equal(runtime.ok, false);
  assert.match(runtime.message, /hardened runtime/);

  const team = policy.assessPersonalSignature({
    expectedLeafSha1: leafSha1,
    ...signatureFixture({
      appDisplay: signatureFixture().appDisplay.replace("not set", "TEAMID1234"),
    }),
  });
  assert.equal(team.ok, false);
  assert.match(team.message, /Team ID/);
  assert.match(team.message, /not fixed by weakening/);
});

test("personal feeds stay out of the public stable release", () => {
  const plan = policy.planPersonalMacRelease({
    version,
    arch: "arm64",
    outputDir: path.join(os.tmpdir(), "personal-unnotarized"),
    latestMacYml: labeledYml(),
    filesPresent: labeledFiles(),
    leafSha256,
  });
  assert.equal(plan.manifestName, "personal-unnotarized-arm64-mac.yml");
  assert.equal(plan.publishedNames.includes("latest-arm64-mac.yml"), false);
  assert.match(plan.writes[0].body, /^# PERSONAL \/ UNNOTARIZED/);
  assert.match(plan.writes[1].body, /Open Anyway/);
  assert.match(plan.writes[1].body, /OSStatus -67050/);
  assert.match(plan.writes[1].body, /This feed is personal-unnotarized-arm64-mac\.yml/);
  assert.doesNotMatch(plan.writes[1].body, /personal-unnotarized-<arch>-mac\.yml/);
  assert.match(plan.publishBlock, /cannot be published as a public stable release/);
  assert.match(plan.publishBlock, /latest-arm64-mac\.yml/);
  assert.match(plan.publishBlock, /latest-x64-mac\.yml/);

  assert.throws(
    () =>
      policy.planPersonalMacRelease({
        version,
        arch: "arm64",
        outputDir: "dist/release-assets",
        latestMacYml: labeledYml(),
        filesPresent: labeledFiles(),
        leafSha256,
      }),
    /personal-unnotarized/
  );
  assert.throws(
    () =>
      policy.planPersonalMacRelease({
        version,
        arch: "arm64",
        outputDir: path.join(os.tmpdir(), "personal-unnotarized"),
        latestMacYml: labeledYml().replaceAll("PERSONAL-UNNOTARIZED", "public"),
        filesPresent: labeledFiles(),
        leafSha256,
      }),
    /labeled/
  );

  assert.match(
    policy.publicStablePublishBlock(["latest-arm64-mac.yml"]),
    /Missing: latest-x64-mac\.yml/
  );
  assert.equal(
    policy.publicStablePublishBlock(["latest-arm64-mac.yml", "latest-x64-mac.yml"]),
    null
  );
  assert.match(
    policy.publicStablePublishBlock([
      "latest-arm64-mac.yml",
      "latest-x64-mac.yml",
      "personal-unnotarized-arm64-mac.yml",
    ]),
    /cannot be published/
  );
});

test("staged personal files rewrite the channel feed and drop a leftover latest-mac.yml", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "samma-personal-stage-"));
  const output = path.join(dir, "personal-unnotarized");
  fs.mkdirSync(output);
  const channelYml = policy.personalUpdateInfoFileName("arm64");
  fs.writeFileSync(path.join(output, channelYml), labeledYml());
  fs.writeFileSync(path.join(output, "latest-mac.yml"), labeledYml());
  const plan = policy.planPersonalMacRelease({
    version,
    arch: "arm64",
    outputDir: output,
    latestMacYml: labeledYml(),
    filesPresent: [...labeledFiles(), "latest-mac.yml"],
    leafSha256,
  });
  assert.equal(plan.manifestName, channelYml);
  policy.applyPersonalPlan(output, plan);
  assert.equal(fs.existsSync(path.join(output, "latest-mac.yml")), false);
  assert.equal(fs.existsSync(path.join(output, "latest-arm64-mac.yml")), false);
  const manifest = fs.readFileSync(path.join(output, plan.manifestName), "utf8");
  assert.match(manifest, /^# PERSONAL \/ UNNOTARIZED/);
  assert.match(manifest, new RegExp(`Leaf SHA-256: ${leafSha256}`));
  assert.match(
    fs.readFileSync(path.join(output, "PERSONAL-UNNOTARIZED.txt"), "utf8"),
    /Open Anyway/
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

test("packaging stops, records, builds, or verifies without crossing those steps", () => {
  const calls = [];
  const deps = {
    writeStdout(text) {
      calls.push(["stdout", text]);
    },
    writeStderr(text) {
      calls.push(["stderr", text]);
    },
    writeLeaf(file, sha) {
      calls.push(["leaf", file, sha]);
    },
    build() {
      calls.push(["build"]);
      return { status: 0 };
    },
    locateApp() {
      return "/tmp/Samma.app";
    },
    inspectApp() {
      return signatureFixture();
    },
    readOutput(dir, arch) {
      calls.push(["readOutput", arch, policy.personalUpdateInfoFileName(arch)]);
      assert.notEqual(policy.personalUpdateInfoFileName(arch), "latest-mac.yml");
      return {
        files: labeledFiles(arch),
        manifestName: policy.personalUpdateInfoFileName(arch),
        yml: labeledYml(arch),
      };
    },
    applyPlan(_dir, plan) {
      calls.push(["apply", plan.manifestName]);
    },
  };

  assert.equal(policy.executePersonalPackaging(identity(), deps), 2);
  assert.deepEqual(
    calls.map((call) => call[0]),
    ["stdout"]
  );

  calls.length = 0;
  assert.equal(policy.executePersonalPackaging(identity({ confirmLeaf: true }), deps), 0);
  assert.deepEqual(
    calls.map((call) => call[0]),
    ["leaf", "build", "readOutput", "apply", "stdout"]
  );
  assert.match(calls.at(-1)[1], /build written/);
  assert.deepEqual(calls[2], ["readOutput", "arm64", "personal-unnotarized-arm64-mac.yml"]);
  assert.equal(calls[3][1], "personal-unnotarized-arm64-mac.yml");

  calls.length = 0;
  deps.build = () => {
    calls.push(["build"]);
    return { status: 3 };
  };
  assert.equal(
    policy.executePersonalPackaging(
      identity({ confirmLeaf: true, recordedLeafStatus: "ok", recordedLeafSha256: leafSha256 }),
      deps
    ),
    3
  );
  assert.deepEqual(
    calls.map((call) => call[0]),
    ["build"]
  );

  calls.length = 0;
  deps.build = () => ({ status: 0 });
  deps.inspectApp = () => signatureFixture({ deepVerifyOk: false });
  assert.equal(
    policy.executePersonalPackaging(
      identity({ confirmLeaf: true, recordedLeafStatus: "ok", recordedLeafSha256: leafSha256 }),
      deps
    ),
    1
  );
  assert.match(calls[0][1], /deep strict codesign verification failed/);

  calls.length = 0;
  assert.equal(
    policy.executePersonalPackaging(
      identity({
        verifyApp: "/Applications/Samma.app",
        recordedLeafStatus: "ok",
        recordedLeafSha256: leafSha256,
      }),
      deps
    ),
    1
  );
  assert.equal(
    calls.some((call) => call[0] === "build" || call[0] === "leaf"),
    false
  );
});

test("identity parsing keeps the hash and rejects keychain writes", () => {
  assert.deepEqual(
    policy.parseFindIdentity(
      '  1) ABCDEF0123456789ABCDEF0123456789ABCDEF01 "Samma Personal"\n     1 valid identities found\n'
    ),
    [{ sha1: "ABCDEF0123456789ABCDEF0123456789ABCDEF01", name: "Samma Personal" }]
  );
  assert.deepEqual(
    policy.parseFindIdentity(
      '  1) ABCDEF0123456789ABCDEF0123456789ABCDEF01 "Samma Personal" (CSSMERR_TP_NOT_TRUSTED)\n'
    ),
    [{ sha1: "ABCDEF0123456789ABCDEF0123456789ABCDEF01", name: "Samma Personal" }]
  );
  assert.equal(policy.parseLeafFile("sha256 " + leafSha256 + "\n"), leafSha256);
  assert.equal(policy.parseLeafFile("sha256 nope"), null);
  assert.equal(policy.formatLeafFile(leafSha256), `sha256 ${leafSha256}\n`);
  assert.throws(() => policy.formatLeafFile("nope"), /SHA-256/);
  assert.doesNotThrow(() =>
    policy.assertReadOnlySecurityArgs(["find-identity", "-p", "codesigning"])
  );
  assert.throws(
    () => policy.assertReadOnlySecurityArgs(["find-identity", "-v", "-p", "codesigning"]),
    /keychain/
  );
  assert.throws(() => policy.assertReadOnlySecurityArgs(["import", "cert.p12"]), /keychain/);
  assert.throws(
    () => policy.assertInspectCodesignArgs(["-s", "Samma Personal", "Samma.app"]),
    /sign/
  );
  const parsed = policy.parsePersonalArgs(["--arch", "x64", "--record-leaf"], "arm64");
  assert.equal(parsed.arch, "x64");
  assert.equal(parsed.recordLeaf, true);
  assert.equal(policy.parsePersonalArgs(["--nope"], "arm64").error, "Unknown argument: --nope");
  assert.equal(
    policy.parsePersonalArgs(["--verify="], "arm64").error,
    "Missing app path after --verify"
  );
});

test("the packager process does not create a signing identity", () => {
  const source = fs.readFileSync(cli, "utf8");
  assert.doesNotMatch(
    source,
    /security import|openssl req|add-trusted-cert|create-keychain|master-disable/
  );
  const help = spawnSync(process.execPath, [cli, "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /does not create a keychain identity/);

  const home = os.homedir();
  const key = path.join(home, ".samma", "personal-signing.key");
  const leaf = policy.personalLeafPath(home);
  const keyBefore = fs.existsSync(key);
  const leafBefore = fs.existsSync(leaf) ? fs.readFileSync(leaf) : null;
  const fakeApp = path.join(os.tmpdir(), `samma-personal-verify-${process.pid}`, "Samma.app");
  fs.mkdirSync(fakeApp, { recursive: true });
  const result = spawnSync(process.execPath, [cli, "--verify", fakeApp], { encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.equal(fs.existsSync(key), keyBefore);
  if (leafBefore == null) assert.equal(fs.existsSync(leaf), false);
  else assert.deepEqual(fs.readFileSync(leaf), leafBefore);
  assert.doesNotMatch(`${result.stdout}${result.stderr}`, /build written/);
  fs.rmSync(path.dirname(fakeApp), { recursive: true, force: true });
});

test("CLI packaging callbacks resolve output against the repo root from another cwd", () => {
  const cliModule = require(cli);
  const expected = path.join(cliModule.repoRoot, policy.PERSONAL_OUTPUT_DIR);
  assert.equal(cliModule.personalOutputDir, expected);
  assert.ok(path.isAbsolute(expected));

  const previous = process.cwd();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "samma-personal-cwd-"));
  const seen = [];
  try {
    process.chdir(tmp);
    assert.notEqual(path.resolve(policy.PERSONAL_OUTPUT_DIR), expected);
    assert.equal(cliModule.resolvePersonalOutputDir(policy.PERSONAL_OUTPUT_DIR), expected);

    const deps = cliModule.withRepoResolvedOutput({
      writeStdout() {},
      writeStderr() {},
      writeLeaf() {},
      build() {
        return { status: 0 };
      },
      locateApp(dir) {
        seen.push(["locate", dir]);
        return path.join(dir, "mac-arm64", "Samma.app");
      },
      inspectApp() {
        return signatureFixture();
      },
      readOutput(dir, arch) {
        seen.push(["read", dir]);
        return {
          files: labeledFiles(arch),
          manifestName: policy.personalUpdateInfoFileName(arch),
          yml: labeledYml(arch),
        };
      },
      applyPlan(dir) {
        seen.push(["apply", dir]);
      },
    });
    assert.equal(policy.executePersonalPackaging(identity({ confirmLeaf: true }), deps), 0);
    assert.deepEqual(seen, [
      ["locate", expected],
      ["read", expected],
      ["apply", expected],
    ]);
  } finally {
    process.chdir(previous);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("non-mac hosts stop with the owner commands", () => {
  const decision = policy.decidePersonalPackaging(identity({ platform: "linux" }));
  assert.equal(decision.exitCode, 2);
  assert.match(decision.message, /owner's Mac/);
  assert.match(decision.message, /security import/);
});

test("installPersonalFindIdentityFallback returns a found identity unchanged", async () => {
  const found = { name: "Trusted", hash: "1".repeat(40) };
  const macCodeSign = {
    findIdentity: async () => found,
  };
  const logs = [];
  policy.installPersonalFindIdentityFallback(leafSha1, {
    macCodeSign,
    loadIdentity: () => {
      throw new Error("should not build a fallback identity");
    },
    log: (message) => logs.push(message),
  });
  assert.equal(await macCodeSign.findIdentity("Developer ID Application", leafSha1), found);
  assert.deepEqual(logs, []);
});

test("installPersonalFindIdentityFallback synthesizes the personal leaf when trusted lookup misses", async () => {
  const macCodeSign = {
    findIdentity: async () => null,
  };
  class Identity {
    constructor(name, hash) {
      this.name = name;
      this.hash = hash;
    }
  }
  const logs = [];
  policy.installPersonalFindIdentityFallback(leafSha1, {
    macCodeSign,
    loadIdentity: () => Identity,
    log: (message) => logs.push(message),
  });
  const identity = await macCodeSign.findIdentity("Developer ID Application", leafSha1.toLowerCase());
  assert.equal(identity.name, policy.PERSONAL_IDENTITY_NAME);
  assert.equal(identity.hash, leafSha1.toUpperCase());
  assert.equal(logs.length, 1);
  assert.match(logs[0], /Samma Personal fallback/);
});

test("installPersonalFindIdentityFallback leaves other qualifiers as null misses", async () => {
  const macCodeSign = {
    findIdentity: async () => null,
  };
  policy.installPersonalFindIdentityFallback(leafSha1, {
    macCodeSign,
    loadIdentity: () => {
      throw new Error("should not build a fallback for another qualifier");
    },
    log: () => {
      throw new Error("should not log for another qualifier");
    },
  });
  assert.equal(await macCodeSign.findIdentity("Developer ID Application", "B".repeat(40)), null);
});

test("installPersonalFindIdentityFallback is idempotent", async () => {
  const macCodeSign = {
    findIdentity: async () => null,
  };
  class Identity {
    constructor(name, hash) {
      this.name = name;
      this.hash = hash;
    }
  }
  const first = policy.installPersonalFindIdentityFallback(leafSha1, {
    macCodeSign,
    loadIdentity: () => Identity,
    log: () => {},
  });
  const second = policy.installPersonalFindIdentityFallback(leafSha1, {
    macCodeSign,
    loadIdentity: () => {
      throw new Error("should not wrap again");
    },
    log: () => {
      throw new Error("should not log on second wrap");
    },
  });
  assert.equal(second, first);
  assert.equal(macCodeSign.findIdentity, first);
});

test("removeFailedPersonalArtifacts deletes installers but keeps the .app", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "samma-personal-artifacts-"));
  try {
    fs.mkdirSync(path.join(tmp, "mac-arm64", "Samma.app"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "Samma-1.0.0-arm64-PERSONAL-UNNOTARIZED.dmg"), "dmg");
    fs.writeFileSync(path.join(tmp, "Samma-1.0.0-arm64-PERSONAL-UNNOTARIZED.zip"), "zip");
    fs.writeFileSync(path.join(tmp, "Samma-1.0.0-arm64-PERSONAL-UNNOTARIZED.dmg.blockmap"), "bm");
    fs.writeFileSync(path.join(tmp, "personal-unnotarized-arm64-mac.yml"), "yml");
    fs.writeFileSync(path.join(tmp, "PERSONAL-UNNOTARIZED.txt"), "txt");
    fs.writeFileSync(path.join(tmp, "keep-notes.txt"), "notes");
    const removed = policy.removeFailedPersonalArtifacts(tmp);
    assert.deepEqual(removed.sort(), [
      "PERSONAL-UNNOTARIZED.txt",
      "Samma-1.0.0-arm64-PERSONAL-UNNOTARIZED.dmg",
      "Samma-1.0.0-arm64-PERSONAL-UNNOTARIZED.dmg.blockmap",
      "Samma-1.0.0-arm64-PERSONAL-UNNOTARIZED.zip",
      "personal-unnotarized-arm64-mac.yml",
    ]);
    assert.equal(fs.existsSync(path.join(tmp, "mac-arm64", "Samma.app")), true);
    assert.equal(fs.existsSync(path.join(tmp, "keep-notes.txt")), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("executePersonalPackaging removes unpackaged artifacts when the signature check fails", () => {
  const removedCalls = [];
  const stderr = [];
  const deps = {
    writeStdout() {},
    writeStderr(text) {
      stderr.push(text);
    },
    writeLeaf() {},
    build() {
      return { status: 0 };
    },
    locateApp() {
      return "/tmp/Samma.app";
    },
    inspectApp() {
      return signatureFixture({ deepVerifyOk: false });
    },
    readOutput() {
      throw new Error("should not read output after a failed signature");
    },
    applyPlan() {
      throw new Error("should not apply a plan after a failed signature");
    },
    removeFailedArtifacts(dir) {
      removedCalls.push(dir);
      return ["Samma-1.0.0-arm64-PERSONAL-UNNOTARIZED.dmg", "personal-unnotarized-arm64-mac.yml"];
    },
  };
  assert.equal(policy.executePersonalPackaging(identity({ confirmLeaf: true }), deps), 1);
  assert.deepEqual(removedCalls, [policy.PERSONAL_OUTPUT_DIR]);
  assert.match(stderr.join(""), /Removed unpackaged artifacts/);
  assert.match(stderr.join(""), /Kept the \.app/);
});

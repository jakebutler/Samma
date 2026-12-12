const test = require("node:test");
const assert = require("node:assert/strict");
const {
  signingMode,
  readPin,
  checkPin,
  checkRequirement,
} = require("../../scripts/lib/macReleaseSigning");
const {
  BUNDLE_ID,
  installSelfSignedIdentityFallback,
} = require("../../scripts/lib/personalMacPackaging");

const apple = {
  APPLE_CERTIFICATE_BASE64: "fixture",
  APPLE_CERTIFICATE_PASSWORD: "fixture",
  APPLE_API_KEY_BASE64: "fixture",
  APPLE_API_KEY_ID: "fixture",
  APPLE_API_ISSUER: "fixture",
  APPLE_TEAM_ID: "fixture",
};
const self = {
  MAC_SELF_SIGNED_CERTIFICATE_BASE64: "fixture",
  MAC_SELF_SIGNED_CERTIFICATE_PASSWORD: "fixture",
};
const pin = { sha1: "AB".repeat(20), sha256: "CD".repeat(32) };

test("complete Developer ID credentials take precedence over self-signed", () => {
  assert.equal(signingMode(apple), "developer-id");
  assert.equal(signingMode({ ...apple, ...self }), "developer-id");
  assert.equal(signingMode(self), "self-signed");
  for (const name of Object.keys(apple)) {
    // A partial Developer ID set never falls back to self-signed.
    assert.throws(() => signingMode({ ...apple, ...self, [name]: "" }), new RegExp(name));
    assert.throws(() => signingMode({ ...apple, [name]: "" }), new RegExp(name));
  }
});

test("incomplete sets fail closed and name missing secrets without printing values", () => {
  assert.throws(() => signingMode({}), /Refusing unsigned/);
  for (const name of Object.keys(self)) {
    assert.throws(
      () => signingMode({ ...self, [name]: "  " }),
      (error) => {
        assert.match(error.message, new RegExp(name));
        assert.doesNotMatch(error.message, /fixture/);
        return true;
      }
    );
  }
});

test("both fingerprints must be configured and match the same leaf", () => {
  const certificate = {
    fingerprint: Array(20).fill("AB").join(":"),
    fingerprint256: Array(32).fill("CD").join(":"),
  };
  assert.deepEqual(
    readPin({ sha1: pin.sha1.toLowerCase(), sha256: pin.sha256.toLowerCase() }),
    pin
  );
  assert.doesNotThrow(() => checkPin(pin, certificate));
  for (const field of ["sha1", "sha256"]) {
    for (const value of ["PLACEHOLDER", "", undefined, "g".repeat(pin[field].length)]) {
      assert.throws(() => readPin({ ...pin, [field]: value }), /placeholder/);
    }
    assert.throws(
      () => checkPin({ ...pin, [field]: "0".repeat(pin[field].length) }, certificate),
      /does not match/
    );
  }
});

test("the public DR must bind the bundle to exactly the pinned leaf across builds", () => {
  const dr = `identifier "${BUNDLE_ID}" and certificate leaf = H"${pin.sha1.toLowerCase()}"`;
  const check = (value) =>
    checkRequirement(`Executable=/app\ndesignated => ${value}\n`, pin, BUNDLE_ID);
  assert.equal(check(dr), dr);
  const shipIt = dr.replace(`"${BUNDLE_ID}"`, "ShipIt");
  assert.equal(checkRequirement(`designated => ${shipIt}`, pin, "ShipIt"), shipIt);
  assert.throws(() => check(shipIt), /stable designated requirement/);
  for (const bad of [
    'cdhash H"abcd"',
    dr + ' and cdhash H"abcd"',
    dr + " or true",
    dr.replace(BUNDLE_ID, "com.example.other"),
    dr.replace("abab", "dead"),
    `identifier "${BUNDLE_ID}" and certificate leaf[subject.CN] = "Samma"`,
  ])
    assert.throws(() => check(bad), /stable designated requirement/);
});

test("trusted lookup fallback is limited to the public Samma hash", async () => {
  const macCodeSign = { findIdentity: async () => null };
  installSelfSignedIdentityFallback("Samma", pin.sha1, { macCodeSign, log: () => {} });
  const lookup = (value) => macCodeSign.findIdentity("Developer ID Application", value);
  assert.equal(await lookup("Samma"), null);
  assert.equal(await lookup("-"), null);
  const identity = await lookup(pin.sha1);
  assert.equal(identity.name, "Samma");
  assert.equal(identity.hash, pin.sha1);
});

test("both macOS jobs supply both complete sets only to signing setup and verify before upload", () => {
  const { readFileSync } = require("node:fs");
  const { join } = require("node:path");
  const { load } = require("js-yaml");
  for (const workflow of ["release", "build-and-notarize"]) {
    const file = join(__dirname, "../../.github/workflows", workflow + ".yml");
    const steps = load(readFileSync(file, "utf8")).jobs["build-macos"].steps;
    const setup = steps.find((step) => step.run === "bash scripts/setup-macos-signing.sh");
    for (const name of Object.keys({ ...apple, ...self })) {
      assert.equal(setup.env[name], "${{ secrets." + name + " }}");
    }
    if (workflow === "build-and-notarize")
      assert.equal(setup.if, "github.event_name != 'pull_request'");
    const build = steps.findIndex((step) =>
      step.run?.includes("--config electron-builder.release.js")
    );
    const verify = steps.findIndex((step) => step.run?.includes("macReleaseSigning.js verify"));
    const upload = steps.findIndex((step) => step.uses?.startsWith("actions/upload-artifact"));
    assert.ok(steps.indexOf(setup) < build && build < verify && verify < upload);
    for (const step of steps.filter((step) => step !== setup)) {
      assert.doesNotMatch(JSON.stringify(step), /MAC_SELF_SIGNED_CERTIFICATE/);
    }
  }
});

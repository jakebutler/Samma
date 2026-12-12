const test = require("node:test");
const assert = require("node:assert/strict");
const { generateKeyPairSync } = require("node:crypto");
const {
  createPublication,
  readPreviousManifest,
  assertReadersKept,
  assertSigningKey,
} = require("../lib/publication.cjs");
const { verifyEnvelope } = require("../lib/envelope.cjs");
const { validateManifest } = require("../lib/schema.cjs");
const { readCatalog } = require("../lib/catalog.cjs");

const base = readCatalog();
const keys = generateKeyPairSync("ed25519");
const tested = ["c".repeat(64)];
const options = {
  data: base,
  sourceCommit: "a".repeat(40),
  headCommit: "a".repeat(40),
  testedClientContracts: tested,
  keyId: "test",
  privateKey: keys.privateKey,
  publishedAt: "2026-11-03T12:00:00Z",
};
const trusted = { test: keys.publicKey.export({ type: "spki", format: "pem" }) };
const open = (envelope) => validateManifest(verifyEnvelope(JSON.stringify(envelope), trusted));

test("v2 continues the v1 version sequence and signs the readers it was tested with", () => {
  const v1 = readPreviousManifest({
    schemaVersion: 1,
    manifestVersion: 3,
    sourceCommit: "f".repeat(40),
    contractHashes: {},
    data: base,
  });
  const manifest = open(createPublication({ ...options, previous: v1 }));
  assert.equal(manifest.schemaVersion, 2);
  assert.equal(manifest.manifestVersion, 4);
  assert.deepEqual(manifest.testedClientContracts, tested);
  assert.match(manifest.contractHashes.schema, /^[a-f0-9]{64}$/);
});

test("reruns are idempotent; rollbacks and removals are handled explicitly", () => {
  const first = open(createPublication({ ...options }));
  assert.equal(createPublication({ ...options, previous: first }), null);
  assert.equal(open(createPublication({ ...options, previous: first, rollback: true })).manifestVersion, 2);
  // A later commit that leaves the catalog and its readers as published is not a version,
  // read back from the published branch as the publishing run reads it.
  const later = { ...options, sourceCommit: "e".repeat(40), headCommit: "e".repeat(40) };
  const published = readPreviousManifest(first);
  assert.equal(createPublication({ ...later, previous: published }), null);
  assert.equal(open(createPublication({ ...later, previous: published, force: true })).manifestVersion, 2);
  const retested = { ...later, testedClientContracts: [...tested, "d".repeat(64)] };
  assert.equal(open(createPublication({ ...retested, previous: published })).manifestVersion, 2);
  const data = structuredClone(base);
  data.cloudProviders[0].models.push({ id: "new-published", name: "New", description: "Fixture" });
  const next = { ...options, sourceCommit: "b".repeat(40), headCommit: "b".repeat(40) };
  const second = open(createPublication({ ...next, data, previous: first }));
  assert.equal(second.manifestVersion, 2);
  assert.throws(
    () => createPublication({ ...next, sourceCommit: "c".repeat(40), headCommit: "c".repeat(40), previous: second }),
    /retire it instead/
  );
});

test("a stale queued source cannot publish after a newer main commit", () => {
  assert.throws(() => createPublication({ ...options, headCommit: "b".repeat(40) }), /Stale source/);
});

test("the app-facing manifest is tolerant at the top level but strict about trust fields", () => {
  const manifest = open(createPublication({ ...options }));
  assert.doesNotThrow(() => validateManifest({ ...manifest, futureField: true }));
  assert.throws(() => validateManifest({ ...manifest, schemaVersion: 1 }));
  assert.throws(() => validateManifest({ ...manifest, testedClientContracts: [] }));
});

test("a publication cannot silently stop testing a reader the last one tested", () => {
  const previous = { testedClientContracts: ["a".repeat(64), "b".repeat(64)] };
  assert.throws(() => assertReadersKept(["a".repeat(64)], previous), /no longer tested: b{64}/);
  assert.doesNotThrow(() => assertReadersKept(["a".repeat(64)], previous, ["b".repeat(64)]));
  assert.doesNotThrow(() => assertReadersKept(["c".repeat(64)], undefined));
  const first = open(createPublication({ ...options }));
  assert.throws(
    () =>
      createPublication({
        ...options,
        sourceCommit: "d".repeat(40),
        headCommit: "d".repeat(40),
        previous: first,
        testedClientContracts: ["e".repeat(64)],
      }),
    /no longer tested/
  );
});

test("a signing key is checked against its pinned public key before anything is published", () => {
  const other = generateKeyPairSync("ed25519");
  assert.doesNotThrow(() => assertSigningKey(keys.privateKey, "test", trusted));
  assert.throws(() => assertSigningKey(other.privateKey, "test", trusted), /not the private half/);
  assert.throws(() => assertSigningKey("not-a-key", "test", trusted), /not the private half/);
  assert.throws(() => assertSigningKey(keys.privateKey, "unpinned", trusted), /not the private half/);
});

test("Samma starts at 18, then increments even when the signer changes", () => {
  const { FIRST_VERSION } = require("../lib/registrySource.cjs");
  const first = open(createPublication({ ...options, initialVersion: FIRST_VERSION }));
  assert.equal(first.manifestVersion, 18);
  const recovery = generateKeyPairSync("ed25519");
  const next = createPublication({
    ...options,
    previous: first,
    initialVersion: FIRST_VERSION,
    force: true,
    keyId: "recovery",
    privateKey: recovery.privateKey,
  });
  const pins = { ...trusted, recovery: recovery.publicKey.export({ type: "spki", format: "pem" }) };
  assert.equal(verifyEnvelope(JSON.stringify(next), pins).manifestVersion, 19);
});

test("real publication requires distinct Ed25519 pins and a configured signer", () => {
  const { assertPublicKeys } = require("../lib/publication.cjs");
  const { keyId } = require("../signing.json");
  const pinned = require("../trusted-keys.json");
  assert.doesNotThrow(() => assertPublicKeys(pinned, keyId, true));
  const slots = { primary: "PLACEHOLDER: primary", recovery: "PLACEHOLDER: recovery" };
  assert.throws(() => assertPublicKeys(slots, "primary"), /public key/);
  const recovery = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" });
  const pins = { ...trusted, recovery };
  assert.doesNotThrow(() => assertPublicKeys(pins, "recovery"));
  assert.throws(() => assertPublicKeys(pins, "unknown"), /Unpinned/);
  assert.throws(() => assertPublicKeys({ ...trusted, recovery: trusted.test }, "test"), /distinct/);
  assert.throws(() => assertPublicKeys({ ...trusted, recovery: slots.recovery }, "test", true), /public key/);
});

test("only the exact inherited tip counts as unpublished in registry CI", async () => {
  const { fetchPublished } = require("../lib/published.cjs");
  const { INHERITED_TIP } = require("../lib/registrySource.cjs");
  assert.equal(await fetchPublished(() => assert.fail("read inherited catalog"), () => INHERITED_TIP), null);
  const tip = () => "e".repeat(40);
  await assert.rejects(fetchPublished(async (url) => {
    assert.equal(url, `https://raw.githubusercontent.com/jakebutler/Samma/${tip()}/v2/manifest.json`);
    return new Response(null, { status: 404 });
  }, tip), /HTTP 404/);
  const other = createPublication({ ...options, keyId: "upstream" });
  await assert.rejects(fetchPublished(async () => Response.json(other), tip), /Untrusted/);
});

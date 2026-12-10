const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const {
  HELPER_NAME_PATTERN,
  listParakeetHelperPaths,
  resolveSigningIdentity,
  signMacosParakeetHelpers,
  readSigningAuthority,
} = require("../../scripts/signMacosParakeetHelpers");

test("matches packaged sherpa helper binary names", () => {
  assert.equal(HELPER_NAME_PATTERN.test("sherpa-onnx-ws-darwin-arm64"), true);
  assert.equal(HELPER_NAME_PATTERN.test("sherpa-onnx-online-ws-darwin-x64"), true);
  assert.equal(HELPER_NAME_PATTERN.test("sherpa-onnx-diarize-darwin-arm64"), true);
  assert.equal(HELPER_NAME_PATTERN.test("whisper-server-darwin-arm64"), false);
  assert.equal(HELPER_NAME_PATTERN.test("libonnxruntime.dylib"), false);
});

test("lists sherpa helpers and the ONNX Runtime dylib for signing", () => {
  const binDir = "/tmp/Samma.app/Contents/Resources/bin";
  const files = listParakeetHelperPaths(binDir, {
    readdirSync: () => [
      "sherpa-onnx-ws-darwin-arm64",
      "sherpa-onnx-online-ws-darwin-arm64",
      "sherpa-onnx-diarize-darwin-arm64",
      "libonnxruntime.dylib",
      "whisper-server-darwin-arm64",
      "macos-mic-listener",
    ],
  });

  assert.deepEqual(files, [
    path.join(binDir, "libonnxruntime.dylib"),
    path.join(binDir, "sherpa-onnx-diarize-darwin-arm64"),
    path.join(binDir, "sherpa-onnx-online-ws-darwin-arm64"),
    path.join(binDir, "sherpa-onnx-ws-darwin-arm64"),
  ]);
});

test("prefers CSC_NAME, then falls back to ad-hoc when discovery is off", () => {
  assert.equal(
    resolveSigningIdentity("/app", { env: { CSC_NAME: "Developer ID Application: Test" } }),
    "Developer ID Application: Test"
  );
  assert.equal(
    resolveSigningIdentity("/app", {
      env: { CSC_IDENTITY_AUTO_DISCOVERY: "false" },
      readAuthority: () => "Samma Personal",
    }),
    "-"
  );
  assert.equal(
    resolveSigningIdentity("/app", {
      env: {},
      readAuthority: () => "Samma Personal",
    }),
    "Samma Personal"
  );
});

test("reads Authority from codesign -dv stderr text", () => {
  const authority = readSigningAuthority("/app", {
    runCodesign: () =>
      "Executable=/app\nIdentifier=com.corvolabs.samma\nAuthority=Samma Personal\nTeamIdentifier=not set\n",
  });
  assert.equal(authority, "Samma Personal");
});

test("signs helpers with entitlements then re-seals the app", () => {
  const appPath = "/tmp/Samma.app";
  const binDir = path.join(appPath, "Contents", "Resources", "bin");
  const calls = [];

  const result = signMacosParakeetHelpers(appPath, {
    identity: "Samma Personal",
    helperEntitlementsPath: "/ents/helper.plist",
    appEntitlementsPath: "/ents/app.plist",
    existsSync: () => true,
    readdirSync: () => ["sherpa-onnx-ws-darwin-arm64", "libonnxruntime.dylib"],
    runCodesign: (args) => calls.push(args),
  });

  assert.equal(result.identity, "Samma Personal");
  assert.equal(result.resealed, true);
  assert.equal(calls.length, 3);

  for (const args of calls.slice(0, 2)) {
    assert.ok(args.includes("--options"));
    assert.ok(args.includes("runtime"));
    assert.ok(args.includes("--timestamp"));
    assert.ok(args.includes("--entitlements"));
    assert.ok(args.includes("/ents/helper.plist"));
  }
  assert.ok(calls[0].includes(path.join(binDir, "libonnxruntime.dylib")));
  assert.ok(calls[1].includes(path.join(binDir, "sherpa-onnx-ws-darwin-arm64")));
  assert.deepEqual(calls[2].slice(-3), ["--entitlements", "/ents/app.plist", appPath]);
});

test("ad-hoc helper signing uses timestamp=none", () => {
  const calls = [];
  signMacosParakeetHelpers("/tmp/Samma.app", {
    identity: "-",
    resealApp: false,
    existsSync: () => true,
    readdirSync: () => ["sherpa-onnx-ws-darwin-arm64"],
    runCodesign: (args) => calls.push(args),
  });
  assert.ok(calls[0].includes("--timestamp=none"));
});

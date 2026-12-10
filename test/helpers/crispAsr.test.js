const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const fs = require("node:fs");
const fsPromises = require("node:fs").promises;
const os = require("node:os");
const path = require("node:path");

const {
  COHERE_NANO_MODEL_ID,
  CRISPASR_MODEL_TYPE,
  isCrispAsrPlatformSupported,
  isLocalSpeechModelAvailable,
  localProviderForModelType,
  withAppLocalSpeechModels,
} = require("../../src/models/appLocalSpeechModels.js");
const { getRegistryData } = require("../../src/models/registryData.js");
const {
  CRISPASR_BINARY,
  CRISPASR_MODELS,
  CRISPASR_RUNTIMES,
  buildCrispAsrArgs,
  crispAsrTimeoutMs,
  getCrispAsrModelFiles,
  getCrispAsrRuntime,
  parseCrispAsrOutput,
  resolveCrispAsrLanguage,
} = require("../../src/helpers/crispAsrArtifacts");
const { getRequiredModelFiles, isCrispAsrModel } = require("../../src/helpers/parakeetModelInfo");
const { CrispAsrManager } = require("../../src/helpers/crispAsr");

test("CrispASR runs only on Apple Silicon Macs", () => {
  assert.equal(isCrispAsrPlatformSupported("darwin", "arm64"), true);
  assert.equal(isCrispAsrPlatformSupported("darwin", "x64"), false);
  assert.equal(isCrispAsrPlatformSupported("win32", "arm64"), false);
  assert.equal(isCrispAsrPlatformSupported("linux", "arm64"), false);
  assert.equal(getCrispAsrRuntime("darwin", "x64"), null);
  assert.equal(getCrispAsrRuntime("darwin", "arm64"), CRISPASR_RUNTIMES["darwin-arm64"]);
  assert.equal(new CrispAsrManager({ platform: "linux", arch: "x64" }).isSupported(), false);
});

test("only Nano is gated by platform in the local speech list", () => {
  const nano = getRegistryData().parakeetModels[COHERE_NANO_MODEL_ID];
  const parakeet = getRegistryData().parakeetModels["parakeet-tdt-0.6b-v3"];
  assert.equal(isLocalSpeechModelAvailable(nano, { platform: "darwin", arch: "arm64" }), true);
  assert.equal(isLocalSpeechModelAvailable(nano, { platform: "win32", arch: "x64" }), false);
  assert.equal(isLocalSpeechModelAvailable(parakeet, { platform: "win32", arch: "x64" }), true);
});

test("the bundled catalog lists Nano as an opt-in Cohere model without a registry download", () => {
  const nano = getRegistryData().parakeetModels[COHERE_NANO_MODEL_ID];
  assert.equal(COHERE_NANO_MODEL_ID, "cohere-transcribe-2-nano");
  assert.equal(nano.modelType, CRISPASR_MODEL_TYPE);
  assert.equal(nano.organization.id, "cohere");
  assert.equal(nano.recommended, undefined);
  assert.equal(nano.downloadUrl, undefined);
  assert.deepEqual(nano.supportedLanguages.length, 14);
  assert.equal(isCrispAsrModel(COHERE_NANO_MODEL_ID), true);
  assert.equal(isCrispAsrModel("parakeet-tdt-0.6b-v3"), false);
});

test("a catalog that already lists the model keeps its own entry", () => {
  const own = { name: "Remote Nano" };
  const catalog = { parakeetModels: { [COHERE_NANO_MODEL_ID]: own } };
  assert.equal(withAppLocalSpeechModels(catalog).parakeetModels[COHERE_NANO_MODEL_ID], own);
  assert.ok(withAppLocalSpeechModels({ parakeetModels: {} }).parakeetModels[COHERE_NANO_MODEL_ID]);
});

test("Nano is saved under the Cohere local provider", () => {
  assert.equal(localProviderForModelType(CRISPASR_MODEL_TYPE), "cohere");
  assert.equal(localProviderForModelType("cohere-transcribe"), "cohere");
  assert.equal(localProviderForModelType("transducer"), "nvidia");
  assert.equal(localProviderForModelType(undefined), "nvidia");
});

test("a Nano install is the GGUF plus the CLI and its dylib", () => {
  const expected = [
    "cohere-transcribe-2-nano-q8_0.gguf",
    "crispasr-macos-arm64/crispasr",
    "crispasr-macos-arm64/libc2pa_c.dylib",
  ];
  assert.deepEqual(getCrispAsrModelFiles(COHERE_NANO_MODEL_ID, "darwin", "arm64"), expected);
  assert.deepEqual(getRequiredModelFiles(COHERE_NANO_MODEL_ID), expected);
  assert.deepEqual(getCrispAsrModelFiles("parakeet-tdt-0.6b-v3"), []);
});

test("downloads are pinned to verified artifacts", () => {
  const model = CRISPASR_MODELS[COHERE_NANO_MODEL_ID];
  assert.match(model.url, /\/resolve\/[0-9a-f]{40}\//);
  assert.equal(model.sha256, "190d17c4cc5eb57cea55d4b8dae41ec1c033c6f7e8a7bd1efcd526d0cc4e9037");
  const runtime = CRISPASR_RUNTIMES["darwin-arm64"];
  assert.match(runtime.url, /\/releases\/download\/v[\d.]+\//);
  assert.match(runtime.sha256, /^[0-9a-f]{64}$/);
});

test("languages Nano doesn't know fall back to its own detection", () => {
  const supported = ["en", "fr", "zh"];
  assert.equal(resolveCrispAsrLanguage("fr", supported), "fr");
  assert.equal(resolveCrispAsrLanguage("zh-CN", supported), "zh");
  assert.equal(resolveCrispAsrLanguage("EN_us", supported), "en");
  assert.equal(resolveCrispAsrLanguage("auto", supported), "auto");
  assert.equal(resolveCrispAsrLanguage("hi", supported), "auto");
  assert.equal(resolveCrispAsrLanguage(undefined, supported), "auto");
});

test("the CLI is asked for a bare verbatim transcript", () => {
  const args = buildCrispAsrArgs({ modelPath: "/m.gguf", audioPath: "/a.wav", language: "de" });
  assert.deepEqual(args.slice(0, 6), ["-m", "/m.gguf", "-f", "/a.wav", "-l", "de"]);
  assert.ok(args.includes("-np") && args.includes("-nt"));
  assert.equal(args[args.indexOf("--transcript-mode") + 1], "verbatim");
  assert.equal(parseCrispAsrOutput("  Hello\n  world.\n"), "Hello world.");
  assert.equal(parseCrispAsrOutput(""), "");
  assert.equal(crispAsrTimeoutMs(30), 90_000);
  assert.equal(crispAsrTimeoutMs(NaN), 60_000);
});

function fakeSpawn(behavior) {
  const calls = [];
  const spawnImpl = (binary, args, options) => {
    const proc = new EventEmitter();
    // PassThrough honours setEncoding("utf8") so multi-byte splits decode like a real child.
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.exitCode = null;
    proc.killed = false;
    proc.kill = () => {
      proc.killed = true;
      setImmediate(() => proc.emit("close", null));
      return true;
    };
    calls.push({ binary, args, options, proc });
    setImmediate(() => behavior(proc));
    return proc;
  };
  return { spawnImpl, calls };
}

async function withTempModelDir(run) {
  const modelDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), "crispasr-install-"));
  try {
    return await run(modelDir);
  } finally {
    await fsPromises.rm(modelDir, { recursive: true, force: true }).catch(() => {});
  }
}

function installTestManager(overrides = {}) {
  const runtime = CRISPASR_RUNTIMES["darwin-arm64"];
  const tarCalls = [];
  const manager = new CrispAsrManager({
    platform: "darwin",
    arch: "arm64",
    checkDiskSpace: async () => ({ ok: true, availableBytes: 1e12 }),
    canLaunchSpeechDecoder: async () => true,
    downloadFile: async (_url, dest) => {
      await fsPromises.mkdir(path.dirname(dest), { recursive: true });
      await fsPromises.writeFile(dest, "downloaded");
    },
    runSystemTar: async (archivePath, stagingDir, options = {}) => {
      tarCalls.push({ archivePath, stagingDir, options });
      const extracted = path.join(stagingDir, runtime.dir);
      await fsPromises.mkdir(extracted, { recursive: true });
      for (const file of runtime.files) {
        await fsPromises.writeFile(
          path.join(extracted, file),
          file === CRISPASR_BINARY ? "bin" : "lib"
        );
      }
    },
    ...overrides,
  });
  return { manager, tarCalls, runtime };
}

test("a clean exit returns the CLI's stdout", async () => {
  const { spawnImpl, calls } = fakeSpawn((proc) => {
    proc.stdout.end("Hello there.\n");
    proc.emit("close", 0);
  });
  const manager = new CrispAsrManager({ platform: "darwin", arch: "arm64", spawnImpl });
  const stdout = await manager._run("/bin/crispasr", ["-m", "x"], { timeoutMs: 1000 });
  assert.equal(stdout, "Hello there.\n");
  assert.deepEqual(calls[0].options.stdio, ["ignore", "pipe", "pipe"]);
});

test("stdout reassembles a multi-byte UTF-8 character split across chunks", async () => {
  const { spawnImpl } = fakeSpawn((proc) => {
    // "café" — é is C3 A9; split after the first byte of the accented character.
    const bytes = Buffer.from("café", "utf8");
    const split = bytes.indexOf(0xc3) + 1;
    proc.stdout.write(bytes.subarray(0, split));
    proc.stdout.write(bytes.subarray(split));
    proc.stdout.end();
    proc.emit("close", 0);
  });
  const manager = new CrispAsrManager({ platform: "darwin", arch: "arm64", spawnImpl });
  assert.equal(await manager._run("/bin/crispasr", [], { timeoutMs: 1000 }), "café");
});

test("a failed run rejects with CRISPASR_FAILED", async () => {
  const { spawnImpl } = fakeSpawn((proc) => {
    proc.stderr.end("model load failed");
    proc.emit("close", 3);
  });
  const manager = new CrispAsrManager({ platform: "darwin", arch: "arm64", spawnImpl });
  await assert.rejects(manager._run("/bin/crispasr", [], { timeoutMs: 1000 }), {
    code: "CRISPASR_FAILED",
  });
});

test("a run that outlives its budget is killed", async () => {
  const { spawnImpl, calls } = fakeSpawn(() => {});
  const manager = new CrispAsrManager({ platform: "darwin", arch: "arm64", spawnImpl });
  await assert.rejects(manager._run("/bin/crispasr", [], { timeoutMs: 20 }), {
    code: "CRISPASR_TIMEOUT",
  });
  assert.equal(calls[0].proc.killed, true);
});

test("an abort kills the run and rejects as cancelled", async () => {
  const { spawnImpl, calls } = fakeSpawn(() => {});
  const manager = new CrispAsrManager({ platform: "darwin", arch: "arm64", spawnImpl });
  const controller = new AbortController();
  const run = manager._run("/bin/crispasr", [], { timeoutMs: 5000, signal: controller.signal });
  setImmediate(() => controller.abort());
  // createAbortError sets name "AbortError" (no isAbort flag).
  await assert.rejects(run, { name: "AbortError", message: "CrispASR transcription cancelled" });
  assert.equal(calls[0].proc.killed, true);
});

test("an abort after the runtime archive downloads removes the tarball", async () => {
  await withTempModelDir(async (modelDir) => {
    const controller = new AbortController();
    const { manager, runtime } = installTestManager({
      downloadFile: async (_url, dest) => {
        await fsPromises.mkdir(path.dirname(dest), { recursive: true });
        await fsPromises.writeFile(dest, "downloaded");
        if (dest.endsWith(`${runtime.dir}.tar.gz`)) controller.abort();
      },
    });
    const archivePath = path.join(modelDir, `${runtime.dir}.tar.gz`);
    await assert.rejects(
      manager.install(COHERE_NANO_MODEL_ID, modelDir, { signal: controller.signal }),
      (error) => error.isAbort === true
    );
    assert.equal(fs.existsSync(archivePath), false);
    assert.equal(fs.existsSync(path.join(modelDir, runtime.dir)), false);
  });
});

test("a beforePublish refusal removes the runtime archive", async () => {
  await withTempModelDir(async (modelDir) => {
    const { manager, runtime, tarCalls } = installTestManager();
    const archivePath = path.join(modelDir, `${runtime.dir}.tar.gz`);
    await assert.rejects(
      manager.install(COHERE_NANO_MODEL_ID, modelDir, {
        beforePublish: () => {
          throw Object.assign(new Error("blocked"), { code: "POLICY_MODEL_BLOCKED" });
        },
      }),
      { code: "POLICY_MODEL_BLOCKED" }
    );
    assert.equal(fs.existsSync(archivePath), false);
    assert.equal(tarCalls.length, 0);
    assert.equal(fs.existsSync(path.join(modelDir, runtime.dir)), false);
  });
});

test("install passes the abort signal to tar and skips publish after cancel", async () => {
  await withTempModelDir(async (modelDir) => {
    const controller = new AbortController();
    let tarSawSignal = null;
    const { manager, runtime } = installTestManager({
      runSystemTar: async (_archivePath, stagingDir, { signal } = {}) => {
        tarSawSignal = signal;
        const extracted = path.join(stagingDir, runtime.dir);
        await fsPromises.mkdir(extracted, { recursive: true });
        for (const file of runtime.files) {
          await fsPromises.writeFile(path.join(extracted, file), "x");
        }
        // Cancel after a successful unpack so the pre-rename abort check refuses publish.
        controller.abort();
      },
    });
    await assert.rejects(
      manager.install(COHERE_NANO_MODEL_ID, modelDir, { signal: controller.signal }),
      (error) => error.isAbort === true
    );
    assert.equal(tarSawSignal, controller.signal);
    assert.equal(fs.existsSync(path.join(modelDir, runtime.dir)), false);
    assert.equal(fs.existsSync(path.join(modelDir, `${runtime.dir}.tar.gz`)), false);
  });
});

test("the workspace policy gate knows Nano as a local transcription model", async () => {
  const loaded = await import("../../src/stores/policyRules.ts");
  const rules = loaded.isKnownLocalModelId ? loaded : loaded.default;
  assert.equal(rules.isKnownLocalModelId("transcription", COHERE_NANO_MODEL_ID), true);
});

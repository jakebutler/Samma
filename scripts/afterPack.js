// electron-builder afterPack hook
//
// Runs after electron-builder assembles the output directory but before the
// final DMG is created. Operates only on the output directory — never touches
// source node_modules/.
//
// 1. Strips non-target platform/arch binaries from onnxruntime-node
//    (saves 150–180 MB per build).
// 2. Checks the pinned FFmpeg sidecar and unpacked ONNX worker.
// 3. Fails the build if a ggml library sits beside whisper-server in bin/.

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const { listPackage } = require("@electron/asar");
const { matchesPin, pinnedAsset } = require("./download-ffmpeg");
const { Arch } = require("app-builder-lib");

// ---------------------------------------------------------------------------
// macOS resource binary signing
// ---------------------------------------------------------------------------

function resolveAppPath(context) {
  if (context.electronPlatformName !== "darwin") {
    return context.appOutDir;
  }

  if (context.appOutDir.endsWith(".app")) {
    return context.appOutDir;
  }

  return path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
}

function resolveResourcesDir(context) {
  return context.electronPlatformName === "darwin"
    ? path.join(resolveAppPath(context), "Contents", "Resources")
    : path.join(context.appOutDir, "resources");
}

function collectFiles(rootDir, skipDirs = new Set()) {
  if (!fs.existsSync(rootDir)) {
    return [];
  }

  const files = [];
  const queue = [rootDir];

  while (queue.length > 0) {
    const currentDir = queue.pop();
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });

    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);

      if (entry.isDirectory()) {
        if (skipDirs.has(fullPath)) continue;
        queue.push(fullPath);
        continue;
      }

      if (entry.isFile()) {
        files.push(fullPath);
      }
    }
  }

  return files;
}

function collectFrameworks(rootDir) {
  if (!fs.existsSync(rootDir)) return [];

  const out = [];
  const queue = [rootDir];

  while (queue.length > 0) {
    const currentDir = queue.pop();
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const fullPath = path.join(currentDir, entry.name);
      if (entry.name.endsWith(".framework")) {
        out.push(fullPath);
        // Don't descend into a framework — the bundle is signed as a unit.
        continue;
      }
      queue.push(fullPath);
    }
  }

  return out;
}

function isMachOBinary(filePath) {
  try {
    const description = execFileSync("file", ["-b", filePath], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });

    return description.includes("Mach-O");
  } catch {
    return false;
  }
}

function registerMacResourceBinariesForSigning(context) {
  if (context.electronPlatformName !== "darwin") {
    return;
  }

  const resourcesDir = resolveResourcesDir(context);
  const frameworks = collectFrameworks(resourcesDir);
  const skipDirs = new Set(frameworks);
  const machOFiles = collectFiles(resourcesDir, skipDirs).filter(isMachOBinary);
  const toRegister = [...frameworks, ...machOFiles];

  if (toRegister.length === 0) {
    return;
  }

  const macConfig = context.packager.platformSpecificBuildOptions;
  const existingBinaries = Array.isArray(macConfig.binaries) ? macConfig.binaries : [];

  macConfig.binaries = [...new Set([...existingBinaries, ...toRegister])];

  console.log(
    `  afterPack: registered ${frameworks.length} framework(s) and ${machOFiles.length} loose Mach-O file(s) under Contents/Resources for signing`
  );
}

// ---------------------------------------------------------------------------
// onnxruntime-node binary stripping
// ---------------------------------------------------------------------------

function stripOnnxruntimeBinaries(context) {
  const platform = context.electronPlatformName; // darwin | linux | win32
  const archName = Arch[context.arch]; // x64 | arm64 | ia32 | universal

  // Resolve the resources directory inside the packed output
  const resourcesDir = resolveResourcesDir(context);

  const onnxBinDir = path.join(
    resourcesDir,
    "app.asar.unpacked",
    "node_modules",
    "onnxruntime-node",
    "bin",
    "napi-v6"
  );

  if (!fs.existsSync(onnxBinDir)) return;

  // For universal macOS builds keep both arm64 and x64 under darwin/
  const keepArchs = archName === "universal" ? ["arm64", "x64"] : [archName];

  const platformDirs = fs.readdirSync(onnxBinDir);
  let totalRemoved = 0;

  for (const dir of platformDirs) {
    const fullPath = path.join(onnxBinDir, dir);
    if (!fs.statSync(fullPath).isDirectory()) continue;

    if (dir !== platform) {
      // Wrong platform — remove entirely
      fs.rmSync(fullPath, { recursive: true, force: true });
      totalRemoved++;
      continue;
    }

    // Right platform — strip non-target architectures
    const archDirs = fs.readdirSync(fullPath);
    for (const arch of archDirs) {
      const archPath = path.join(fullPath, arch);
      if (!fs.statSync(archPath).isDirectory()) continue;
      if (!keepArchs.includes(arch)) {
        fs.rmSync(archPath, { recursive: true, force: true });
        totalRemoved++;
      }
    }
  }

  if (totalRemoved > 0) {
    console.log(
      `  afterPack: stripped ${totalRemoved} non-target onnxruntime-node directories (keeping ${platform}/${keepArchs.join(",")})`
    );
  }
}

// ---------------------------------------------------------------------------
// Bundled binary verification
// ---------------------------------------------------------------------------

function verifyMeetingAecHelper(context) {
  const archName = Arch[context.arch];
  const binaryName = `meeting-aec-helper-darwin-${archName}`;
  const resourcesDir = resolveResourcesDir(context);
  const binaryPath = path.join(resourcesDir, "bin", binaryName);

  if (!fs.existsSync(binaryPath)) {
    console.warn(`  afterPack: missing optional meeting AEC helper (${binaryName})`);
    return;
  }

  fs.chmodSync(binaryPath, 0o755);
}

// whisper-server's ggml_backend_load_all() loads every ggml library in its own
// folder. llama.cpp's, built against another ggml version, abort it at startup
// (1.12.1), so they belong in bin/llama (download-llama-server.js).
const GGML_LIBRARY = /^(lib)?ggml.*\.(dll|dylib|so(\.\d+)*)$/i;

function verifyNoGgmlBesideWhisperServer(binDir) {
  if (!fs.existsSync(binDir)) return;
  const strays = fs.readdirSync(binDir).filter((name) => GGML_LIBRARY.test(name));
  if (strays.length > 0) {
    throw new Error(
      `afterPack: ${strays.join(", ")} must not ship in ${binDir} — whisper-server loads every ggml library beside it and crashes on another build's; run npm run download:llama-server to move llama.cpp into bin/llama`
    );
  }
}

function verifyFFmpeg(resources, platformArch, manifest) {
  const file = path.join(resources, "bin", "ffmpeg");
  if (!matchesPin(file, pinnedAsset(platformArch, manifest).sha256)) {
    throw new Error(`afterPack: missing or unverified ${file} for ${platformArch}`);
  }
  fs.accessSync(file, fs.constants.X_OK);

  const legacy = /(^|[/\\])ffmpeg-static([/\\]|$)/i;
  const archive = path.join(resources, "app.asar");
  if (
    listPackage(archive).some((entry) => legacy.test(entry)) ||
    collectFiles(resources).some((entry) => legacy.test(path.relative(resources, entry)))
  ) {
    throw new Error("afterPack: ffmpeg-static must never ship in the application");
  }
}

function verifyUnpackedBinaries(context) {
  const unpackedDir = path.join(resolveResourcesDir(context), "app.asar.unpacked");
  const onnxWorkerPath = path.join(unpackedDir, "src", "workers", "onnxWorker.js");
  if (!fs.existsSync(onnxWorkerPath)) {
    throw new Error(
      `afterPack: missing ${onnxWorkerPath} — src/workers was not unpacked from app.asar (asarUnpack/packaging failure); the ONNX utility process would crash-loop in the packed app`
    );
  }

  console.log("  afterPack: verified unpacked bundled binaries");
}

// ---------------------------------------------------------------------------
// Model catalog pin
// ---------------------------------------------------------------------------

// Only release.yml pins the signed publication of the bundled catalog. Any other build
// bundles it as version 0, which every cached publication overrides, even an older one.
function verifyRegistryPinned(argv, metadata) {
  if (metadata.publicationCommit) return;
  const index = argv.findIndex(
    (arg) => arg === "--publish" || arg === "-p" || arg.startsWith("--publish=")
  );
  const policy = index === -1 ? null : (argv[index].split("=")[1] ?? argv[index + 1]);
  if (policy && policy !== "never") {
    throw new Error(
      "afterPack: this build publishes but bundles model catalog version 0. Run `npm run model-registry:pin-release` first."
    );
  }
  console.warn(
    "  afterPack: model catalog not pinned (version 0); fine for testing, not for release"
  );
}

// ---------------------------------------------------------------------------
// macOS Electron helper discovery
// ---------------------------------------------------------------------------

// Electron resolves helpers as `${CFBundleName} Helper.app`. extendInfo used to
// set CFBundleName to the Unicode display name while helpers stayed ASCII
// productFilename — launch then FATAL'd with "Unable to find helper app".
function verifyMacHelperBundleNames(context) {
  if (context.electronPlatformName !== "darwin") return;

  const appPath = resolveAppPath(context);
  const plistPath = path.join(appPath, "Contents", "Info.plist");
  const frameworksDir = path.join(appPath, "Contents", "Frameworks");
  const bundleName = execFileSync(
    "/usr/bin/plutil",
    ["-extract", "CFBundleName", "raw", "-o", "-", plistPath],
    { encoding: "utf8" }
  ).trim();
  const required = [
    `${bundleName} Helper.app`,
    `${bundleName} Helper (GPU).app`,
    `${bundleName} Helper (Plugin).app`,
    `${bundleName} Helper (Renderer).app`,
  ];
  const missing = required.filter((name) => !fs.existsSync(path.join(frameworksDir, name)));
  if (missing.length > 0) {
    throw new Error(
      `afterPack: CFBundleName "${bundleName}" must match helper apps on disk; missing: ${missing.join(", ")}`
    );
  }
  console.log(`  afterPack: verified helper apps match CFBundleName "${bundleName}"`);
}

// ---------------------------------------------------------------------------
// Main hook
// ---------------------------------------------------------------------------

exports.default = async function (context) {
  verifyRegistryPinned(process.argv, require("../src/models/registryMetadata.json"));
  stripOnnxruntimeBinaries(context);
  verifyMeetingAecHelper(context);
  verifyFFmpeg(
    resolveResourcesDir(context),
    `${context.electronPlatformName}-${Arch[context.arch]}`
  );
  verifyUnpackedBinaries(context);
  verifyNoGgmlBesideWhisperServer(path.join(resolveResourcesDir(context), "bin"));
  verifyMacHelperBundleNames(context);
  registerMacResourceBinariesForSigning(context);
};

exports.verifyNoGgmlBesideWhisperServer = verifyNoGgmlBesideWhisperServer;
exports.verifyRegistryPinned = verifyRegistryPinned;
exports.verifyFFmpeg = verifyFFmpeg;

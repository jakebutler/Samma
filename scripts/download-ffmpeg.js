const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { downloadFile, parseArgs, setExecutable } = require("./lib/download-utils");
const release = require("./ffmpeg-release.json");

function pinnedAsset(platformArch, manifest = release) {
  const name = `ffmpeg-${platformArch}`;
  const sha256 = manifest.sha256[name];
  if (!/^[0-9a-f]{64}$/.test(sha256)) {
    throw new Error(
      `Missing FFmpeg SHA-256 pin for ${name}. Publish ${manifest.tag} from main with Build FFmpeg, then review and commit its binary hashes in scripts/ffmpeg-release.json before packaging.`
    );
  }
  return {
    sha256,
    url: `https://github.com/jakebutler/Samma/releases/download/${manifest.tag}/${name}`,
  };
}

function matchesPin(file, sha256) {
  return (
    fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() &&
    createHash("sha256").update(fs.readFileSync(file)).digest("hex") === sha256
  );
}

async function installFFmpeg(file, asset, download = downloadFile) {
  if (!matchesPin(file, asset.sha256)) {
    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true });
    const staging = fs.mkdtempSync(path.join(dir, ".ffmpeg-"));
    try {
      const pending = path.join(staging, "ffmpeg");
      await download(asset.url, pending);
      if (!matchesPin(pending, asset.sha256)) {
        throw new Error(`FFmpeg SHA-256 mismatch for ${asset.url}`);
      }
      fs.renameSync(pending, file);
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  }
  setExecutable(file);
}

if (require.main === module) {
  const { platformArch } = parseArgs();
  const file = path.resolve(__dirname, "../resources/bin/ffmpeg");
  installFFmpeg(file, pinnedAsset(platformArch)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { installFFmpeg, matchesPin, pinnedAsset };

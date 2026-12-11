const fs = require("fs");
const fsPromises = require("fs").promises;
const path = require("path");
const { spawn } = require("child_process");
const debugLogger = require("./debugLogger");
const {
  downloadFile: defaultDownloadFile,
  verifyFileSha256,
  checkDiskSpace: defaultCheckDiskSpace,
} = require("./downloadUtils");
const { runSystemTar: defaultRunSystemTar } = require("./systemTar");
const { convertToWav, isPcm16Mono16kWav } = require("./ffmpegUtils");
const { getSafeTempDir } = require("./safeTempDir");
const { createAbortError } = require("./abortError");
const { killProcess } = require("../utils/process");
const { canLaunchSpeechDecoder: defaultCanLaunchSpeechDecoder } = require("../utils/serverUtils");
const {
  CRISPASR_BINARY,
  getCrispAsrRuntime,
  getCrispAsrModel,
  createUnsupportedError,
  resolveCrispAsrLanguage,
  buildCrispAsrArgs,
  parseCrispAsrOutput,
  crispAsrTimeoutMs,
  wavDurationSeconds,
} = require("./crispAsrArtifacts");

// Room an install reserves: both downloads plus the unpacked runtime while they all exist.
const CRISPASR_DISK_SPACE_FACTOR = 1.5;
const STDERR_TAIL_CHARS = 2000;

const cancelled = () => createAbortError("CrispASR transcription cancelled");

async function hasVerifiedFile(filePath, artifact, signal) {
  const stats = await fsPromises.stat(filePath).catch(() => null);
  if (!stats || stats.size !== artifact.sizeBytes) return false;
  try {
    await verifyFileSha256(filePath, artifact.sha256, signal);
    return true;
  } catch (error) {
    if (error.isAbort) throw error;
    await fsPromises.unlink(filePath).catch(() => {});
    return false;
  }
}

/** Runs CrispASR models: the pinned CLI and GGUF install into the model's directory. */
class CrispAsrManager {
  constructor({
    platform = process.platform,
    arch = process.arch,
    spawnImpl = spawn,
    downloadFile: downloadFileImpl = defaultDownloadFile,
    runSystemTar: runSystemTarImpl = defaultRunSystemTar,
    checkDiskSpace: checkDiskSpaceImpl = defaultCheckDiskSpace,
    canLaunchSpeechDecoder: canLaunchSpeechDecoderImpl = defaultCanLaunchSpeechDecoder,
  } = {}) {
    this.platform = platform;
    this.arch = arch;
    this.spawnImpl = spawnImpl;
    this.downloadFile = downloadFileImpl;
    this.runSystemTar = runSystemTarImpl;
    this.checkDiskSpace = checkDiskSpaceImpl;
    this.canLaunchSpeechDecoder = canLaunchSpeechDecoderImpl;
    // One decode at a time: each run loads the whole model, and preview chunks would
    // otherwise stack copies of it beside the final pass.
    this.queue = Promise.resolve();
  }

  isSupported() {
    return getCrispAsrRuntime(this.platform, this.arch) !== null;
  }

  getBinaryPath(modelDir) {
    const runtime = getCrispAsrRuntime(this.platform, this.arch);
    return runtime ? path.join(modelDir, runtime.dir, CRISPASR_BINARY) : null;
  }

  /**
   * Downloads the model's GGUF and the CrispASR runtime into modelDir. `signal` is
   * createDownloadSignal's; `beforePublish` runs once both downloads are verified,
   * before anything is unpacked.
   */
  async install(modelId, modelDir, { signal, onProgress, beforePublish } = {}) {
    const runtime = getCrispAsrRuntime(this.platform, this.arch);
    if (!runtime) throw createUnsupportedError();
    const model = getCrispAsrModel(modelId);
    if (!model) throw new Error(`Unknown CrispASR model: ${modelId}`);

    const totalBytes = model.sizeBytes + runtime.sizeBytes;
    await fsPromises.mkdir(modelDir, { recursive: true });

    const ggufPath = path.join(modelDir, model.fileName);
    const ggufReady = await hasVerifiedFile(ggufPath, model, signal);
    const requiredSpace =
      ((ggufReady ? 0 : model.sizeBytes) + runtime.sizeBytes) * CRISPASR_DISK_SPACE_FACTOR;
    const spaceCheck = await this.checkDiskSpace(modelDir, requiredSpace);
    if (!spaceCheck.ok) {
      throw new Error(
        `Not enough disk space to download the model. Need ~${Math.round(requiredSpace / 1_000_000)}MB, ` +
          `only ${Math.round(spaceCheck.availableBytes / 1_000_000)}MB available.`
      );
    }

    if (!ggufReady) {
      await this.downloadFile(model.url, ggufPath, {
        expectedSha256: model.sha256,
        timeout: 600000,
        signal,
        onProgress: (downloaded) => onProgress?.(downloaded, totalBytes),
      });
    }

    // Any exit after the archive download starts must drop archivePath. downloadFile
    // itself writes to `${archivePath}.tmp` and unlinks that temp on abort/failure,
    // so a cancelled download never leaves the final archive name behind — only a
    // finished archive (abort after download, beforePublish throw, extract fail)
    // needs this outer cleanup.
    const archivePath = path.join(modelDir, `${runtime.dir}.tar.gz`);
    try {
      await this.downloadFile(runtime.url, archivePath, {
        expectedSha256: runtime.sha256,
        timeout: 600000,
        signal,
        onProgress: (downloaded) => onProgress?.(model.sizeBytes + downloaded, totalBytes),
      });
      if (signal?.aborted) throw Object.assign(new Error("Download cancelled"), { isAbort: true });

      await beforePublish?.();
      const stagingDir = path.join(modelDir, `temp-extract-${runtime.dir}`);
      try {
        await fsPromises.rm(stagingDir, { recursive: true, force: true });
        await fsPromises.mkdir(stagingDir, { recursive: true });
        await this.runSystemTar(archivePath, stagingDir, { signal });
        const extracted = path.join(stagingDir, runtime.dir);
        const missing = runtime.files.filter((file) => !fs.existsSync(path.join(extracted, file)));
        if (missing.length > 0) {
          throw Object.assign(
            new Error(`CrispASR archive is missing required files: ${missing.join(", ")}`),
            { code: "EXTRACTION_FAILED" }
          );
        }
        await fsPromises.chmod(path.join(extracted, CRISPASR_BINARY), 0o755);
        if (signal?.aborted)
          throw Object.assign(new Error("Download cancelled"), { isAbort: true });
        const runtimeDir = path.join(modelDir, runtime.dir);
        await fsPromises.rm(runtimeDir, { recursive: true, force: true });
        await fsPromises.rename(extracted, runtimeDir);
      } finally {
        await fsPromises.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      }
    } finally {
      await fsPromises.unlink(archivePath).catch(() => {});
    }

    const binaryPath = this.getBinaryPath(modelDir);
    if (!(await this.canLaunchSpeechDecoder(binaryPath))) {
      // The weights stay for the next attempt; only the runtime that won't start goes.
      await fsPromises.rm(path.dirname(binaryPath), { recursive: true, force: true });
      throw Object.assign(new Error("The CrispASR runtime could not be started on this Mac."), {
        code: "CRISPASR_LAUNCH_FAILED",
      });
    }
    debugLogger.info("CrispASR model installed", { modelId, runtime: runtime.version });
  }

  transcribe(audioBuffer, options = {}) {
    const run = this.queue.then(() => {
      if (options.signal?.aborted) throw cancelled();
      return this._transcribe(audioBuffer, options);
    });
    this.queue = run.catch(() => {});
    return run;
  }

  async _transcribe(audioBuffer, { modelId, modelDir, language, supportedLanguages, signal }) {
    if (!this.isSupported()) throw createUnsupportedError();
    const model = getCrispAsrModel(modelId);
    if (!model) throw new Error(`Unknown CrispASR model: ${modelId}`);

    const workDir = await fsPromises.mkdtemp(path.join(getSafeTempDir(), "crispasr-"));
    try {
      const wavPath = path.join(workDir, "audio.wav");
      if (isPcm16Mono16kWav(audioBuffer)) {
        await fsPromises.writeFile(wavPath, audioBuffer);
      } else {
        const inputPath = path.join(workDir, "input.audio");
        await fsPromises.writeFile(inputPath, audioBuffer);
        await convertToWav(inputPath, wavPath, { sampleRate: 16000, channels: 1, signal });
      }
      if (signal?.aborted) throw cancelled();

      const durationSeconds = wavDurationSeconds((await fsPromises.stat(wavPath)).size);
      const args = buildCrispAsrArgs({
        modelPath: path.join(modelDir, model.fileName),
        audioPath: wavPath,
        language: resolveCrispAsrLanguage(language, supportedLanguages),
      });
      const startTime = Date.now();
      const stdout = await this._run(this.getBinaryPath(modelDir), args, {
        cwd: workDir,
        signal,
        timeoutMs: crispAsrTimeoutMs(durationSeconds),
      });
      const elapsed = Date.now() - startTime;
      debugLogger.debug("CrispASR transcription complete", { modelId, durationSeconds, elapsed });
      return { text: parseCrispAsrOutput(stdout), elapsed };
    } finally {
      await fsPromises.rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  _run(binaryPath, args, { cwd, signal, timeoutMs }) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(cancelled());
        return;
      }
      let proc;
      try {
        proc = this.spawnImpl(binaryPath, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
      } catch (error) {
        reject(new Error(`Failed to start CrispASR: ${error.message}`));
        return;
      }

      // Decode as a stream so a multi-byte UTF-8 character split across chunks
      // (common for non-ASCII languages) is not corrupted by per-chunk toString().
      proc.stdout.setEncoding("utf8");
      proc.stderr.setEncoding("utf8");

      let stdout = "";
      let stderr = "";
      let settled = false;
      let timer = null;
      const finish = (callback, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        callback(value);
      };
      const onAbort = () => {
        killProcess(proc, "SIGKILL");
        finish(reject, cancelled());
      };
      timer = setTimeout(() => {
        killProcess(proc, "SIGKILL");
        finish(
          reject,
          Object.assign(new Error(`CrispASR timed out after ${timeoutMs}ms`), {
            code: "CRISPASR_TIMEOUT",
          })
        );
      }, timeoutMs);
      signal?.addEventListener("abort", onAbort, { once: true });

      proc.stdout.on("data", (data) => {
        stdout += data;
      });
      proc.stderr.on("data", (data) => {
        stderr = (stderr + data).slice(-STDERR_TAIL_CHARS);
      });
      proc.on("error", (error) => {
        finish(reject, new Error(`Failed to start CrispASR: ${error.message}`));
      });
      proc.on("close", (code) => {
        if (settled) return;
        if (code === 0) {
          finish(resolve, stdout);
          return;
        }
        debugLogger.warn("CrispASR exited with an error", { code, stderr: stderr.slice(-500) });
        finish(
          reject,
          Object.assign(new Error(`CrispASR exited with code ${code}`), { code: "CRISPASR_FAILED" })
        );
      });
    });
  }
}

module.exports = { CrispAsrManager };

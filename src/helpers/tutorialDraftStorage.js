const fs = require("node:fs");
const path = require("node:path");
const { randomUUID, createHash } = require("node:crypto");

const { compareCaptureOrder } = require("./clickBursts");
const { imageRefs, packageAssetRef } = require("./tutorialAssets");

const isId = (v) =>
  typeof v === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
const integer = (v) => Number.isSafeInteger(v) && v >= 0;
const positive = (v) => integer(v) && v > 0;
const modelId = (v) => typeof v === "string" && /^[\w][\w.-]{0,159}$/.test(v);
const nonempty = (v) => typeof v === "string" && v.trim().length > 0;
const exact = (v, keys) =>
  v !== null &&
  typeof v === "object" &&
  !Array.isArray(v) &&
  Object.keys(v).length === keys.length &&
  keys.every((k) => Object.hasOwn(v, k));
const codes = {
  transcribe: [
    "transcription_model_missing",
    "no_speech",
    "transcription_failed",
    "input_missing",
    "busy",
  ],
  write: ["writer_model_missing", "writing_failed", "busy"],
  save: ["note_save_failed", "input_missing", "note_deleted"],
  export: ["export_failed", "input_missing", "note_deleted"],
};
const validFailure = (f) => f && Object.hasOwn(codes, f.stage) && codes[f.stage].includes(f.code);
const phases = ["ready", "transcribing", "writing", "exporting", "completed", "discarded"];
const kind = (v) => v === "basic" || v === "rewritten";
const snapshot = (s) =>
  exact(s, ["whisperModel", "writerModel", "language"]) &&
  [s.whisperModel, s.writerModel].every((v) => v === null || modelId(v)) &&
  (s.language === null ||
    (typeof s.language === "string" && /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i.test(s.language)));
class TutorialError extends Error {
  constructor(code, stage) {
    super(code);
    this.code = code;
    this.stage = stage;
  }
}
function fail(code, stage) {
  throw new TutorialError(code, stage);
}
function validManifest(manifest, id) {
  if (!(
    manifest?.version === 1 &&
    manifest.id === id &&
    isId(id) &&
    (manifest.ownerAccountId === null || nonempty(manifest.ownerAccountId)) &&
    nonempty(manifest.title) &&
    integer(manifest.startedAtMs) &&
    integer(manifest.stoppedAtMs) &&
    integer(manifest.durationMs) &&
    manifest.durationMs === manifest.stoppedAtMs - manifest.startedAtMs &&
    manifest.audioFile === "narration.wav" &&
    integer(manifest.audioBytes) &&
    manifest.audioBytes >= 44 &&
    Array.isArray(manifest.events) &&
    (manifest.screenshotsIncomplete === undefined ||
      typeof manifest.screenshotsIncomplete === "boolean") &&
    snapshot(manifest.settings) &&
    phases.includes(manifest.phase) &&
    (manifest.failure === null ||
      (exact(manifest.failure, ["code", "stage"]) && validFailure(manifest.failure))) &&
    (manifest.noteId === null || positive(manifest.noteId)) &&
    (manifest.resultKind === null || kind(manifest.resultKind)) &&
    (manifest.phase !== "completed" || (positive(manifest.noteId) && kind(manifest.resultKind)))
  ))
    return false;
  const seen = new Set();
  return manifest.events.every((e, i) => {
    const prev = manifest.events[i - 1];
    if (
      !e ||
      !positive(e.seq) ||
      seen.has(e.seq) ||
      !integer(e.tMs) ||
      (e.capturedAtMs !== undefined && !integer(e.capturedAtMs)) ||
      (e.clockMs !== undefined && !integer(e.clockMs)) ||
      e.file !== `shot-${String(e.seq).padStart(4, "0")}.png` ||
      !["click", "manual"].includes(e.source) ||
      typeof e.nearUniform !== "boolean" ||
      (prev && (e.tMs - prev.tMs || compareCaptureOrder(e, prev)) < 0)
    )
      return false;
    seen.add(e.seq);
    return true;
  });
}
function validArtifact(name, a, manifest) {
  if (!(
    a?.version === 1 &&
    a.draftId === manifest.id &&
    a.whisperModel === manifest.settings.whisperModel &&
    a.language === manifest.settings.language
  ))
    return false;
  if (name === "transcript.json")
    return (
      modelId(a.whisperModel) &&
      nonempty(a.text) &&
      nonempty(a.basicMarkdown) &&
      Array.isArray(a.segments) &&
      a.segments.every(
        (s) =>
          s && integer(s.start) && integer(s.end) && s.end >= s.start && typeof s.text === "string"
      )
    );
  if (
    name !== "output.json" ||
    !nonempty(a.markdown) ||
    !kind(a.resultKind) ||
    (a.resultKind === "rewritten" &&
      !(modelId(a.writerModel) && a.writerModel === manifest.settings.writerModel)) ||
    (a.transcriptText !== undefined && !nonempty(a.transcriptText)) ||
    !Array.isArray(a.images)
  )
    return false;
  const order = new Map(manifest.events.map((e, i) => [e.file, i]));
  const refs = imageRefs(a.markdown);
  return (
    refs.length === a.images.length &&
    a.images.every(
      (file, i) =>
        refs[i] === packageAssetRef(manifest.id, file) &&
        order.has(file) &&
        (!i || order.get(a.images[i - 1]) < order.get(file))
    )
  );
}

function syncDir(dir) {
  const fd = fs.openSync(dir, fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
function regular(file) {
  const st = fs.lstatSync(file);
  if (!st.isFile() || st.nlink !== 1) fail("input_missing", "save");
  return st;
}
function directory(dir) {
  if (!fs.lstatSync(dir).isDirectory()) fail("input_missing", "save");
  return dir;
}
function treeBytes(dir) {
  let bytes = 0;
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name);
    const st = fs.lstatSync(file);
    if (st.isDirectory()) bytes += treeBytes(file);
    else if (st.isFile()) bytes += st.size;
  }
  return bytes;
}

class TutorialDraftStorage {
  // root is the app-owned tutorial-sessions directory beneath trusted userData.
  constructor(root) {
    this.root = path.resolve(root);
  }
  rootDir(create = false) {
    if (create && !fs.existsSync(this.root)) {
      fs.mkdirSync(this.root, { mode: 0o700 });
      syncDir(path.dirname(this.root));
    }
    return directory(this.root);
  }
  dir(id) {
    if (!isId(id)) fail("invalid_request");
    return directory(path.join(this.rootDir(), id));
  }
  create(id, owner) {
    if (!isId(id)) fail("invalid_request");
    const dir = path.join(this.rootDir(true), id);
    fs.mkdirSync(dir, { mode: 0o700 });
    if (owner !== undefined) {
      try {
        this.write(id, "owner.json", { version: 1, id, owner });
      } catch (error) {
        fs.rmSync(dir, { recursive: true, force: true });
        throw error;
      }
    }
    syncDir(this.root);
    return dir;
  }
  ids() {
    try {
      return fs
        .readdirSync(this.rootDir(), { withFileTypes: true })
        .filter((e) => e.isDirectory() && isId(e.name))
        .map((e) => e.name);
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
  }
  input(id, name) {
    if (name !== "narration.wav" && !/^shot-[0-9]{4,}\.png$/.test(name)) fail("invalid_request");
    const file = path.join(this.dir(id), name);
    regular(file);
    return file;
  }
  read(id, name) {
    if (!["draft.json", "transcript.json", "output.json", "owner.json"].includes(name))
      fail("invalid_request");
    const file = path.join(this.dir(id), name);
    regular(file);
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1) fail("input_missing", "save");
      return JSON.parse(fs.readFileSync(fd, "utf8"));
    } finally {
      fs.closeSync(fd);
    }
  }
  manifest(id) {
    const manifest = this.read(id, "draft.json");
    if (!validManifest(manifest, id)) fail("invalid_request");
    return manifest;
  }
  recordedOwner(id) {
    try {
      const marker = this.read(id, "owner.json");
      if (
        marker?.version === 1 &&
        marker.id === id &&
        (marker.owner === null || nonempty(marker.owner))
      )
        return marker.owner;
    } catch (e) {
      if (!(e instanceof SyntaxError || e instanceof TutorialError || e.code === "ENOENT")) throw e;
    }
    try {
      return this.manifest(id).ownerAccountId;
    } catch (e) {
      if (!(e instanceof SyntaxError || e instanceof TutorialError || e.code === "ENOENT")) throw e;
      return undefined;
    }
  }
  artifact(manifest, name) {
    try {
      const a = this.read(manifest.id, name);
      return validArtifact(name, a, manifest) ? a : null;
    } catch (error) {
      if (error instanceof SyntaxError || error instanceof TutorialError || error.code === "ENOENT")
        return null;
      throw error;
    }
  }
  write(id, name, data) {
    const dir = this.dir(id);
    if (!["draft.json", "transcript.json", "output.json", "owner.json"].includes(name))
      fail("invalid_request");
    const target = path.join(dir, name);
    const temp = path.join(dir, `.${name}.${randomUUID()}.tmp`);
    try {
      const fd = fs.openSync(temp, "wx", 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify(data));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      // rename replaces only the directory entry, never follows a target link.
      fs.renameSync(temp, target);
      syncDir(dir);
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }
  putManifest(manifest) {
    if (!validManifest(manifest, manifest.id)) fail("stop_save_failed");
    this.write(manifest.id, "draft.json", manifest);
  }
  putArtifact(manifest, name, body) {
    // Bind the checkpoint to exactly the model settings it depends on. A settings
    // override is one atomic manifest write, even if the process dies immediately.
    const a = {
      ...body,
      version: 1,
      draftId: manifest.id,
      whisperModel: manifest.settings.whisperModel,
      language: manifest.settings.language,
    };
    if (name === "output.json")
      a.writerModel = a.resultKind === "rewritten" ? manifest.settings.writerModel : null;
    if (!validArtifact(name, a, manifest)) fail("invalid_request");
    this.write(manifest.id, name, a);
    return a;
  }
  seal(record, ownerAccountId, settings, interrupted) {
    const audio = this.input(record.id, "narration.wav");
    if (audio !== record.audioPath) fail("stop_save_failed");
    const events = record.events.map((e) => {
      const file = path.basename(e.screenshotPath);
      const input = this.input(record.id, file);
      if (input !== e.screenshotPath) fail("stop_save_failed");
      const fd = fs.openSync(input, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try {
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      return {
        seq: e.seq,
        tMs: e.t,
        capturedAtMs: e.capturedAtMs,
        clockMs: e.clockMs,
        file,
        source: e.source,
        nearUniform: !!e.nearUniform,
      };
    });
    this.putManifest({
      version: 1,
      id: record.id,
      ownerAccountId,
      title: "Tutorial",
      startedAtMs: record.startedAt,
      stoppedAtMs: record.endedAt,
      durationMs: record.endedAt - record.startedAt,
      audioFile: "narration.wav",
      audioBytes: regular(audio).size,
      events,
      settings,
      phase: "ready",
      failure: null,
      noteId: null,
      resultKind: null,
      recordingInterrupted: interrupted,
      ...(record.screenshotsIncomplete && { screenshotsIncomplete: true }),
    });
  }
  bytes(id) {
    return treeBytes(this.dir(id));
  }
  // Rename the entire retired tree before unlinking anything. Even if rm
  // removes its manifest first and then fails, startup can finish exactly
  // this owner’s retired tree without touching a legacy manifestless folder.
  retiredPrefix(owner) {
    const scope = createHash("sha256").update(JSON.stringify(owner)).digest("hex");
    return `.retired-${scope}-`;
  }
  retiredPath(id, owner) {
    if (!isId(id)) fail("invalid_request");
    return path.join(this.rootDir(), this.retiredPrefix(owner) + id);
  }
  hasRetired(id, owner) {
    try {
      return fs.lstatSync(this.retiredPath(id, owner)).isDirectory();
    } catch (e) {
      if (e.code === "ENOENT") return false;
      throw e;
    }
  }
  finishRetired(id, owner) {
    fs.rmSync(directory(this.retiredPath(id, owner)), { recursive: true });
    syncDir(this.root);
  }
  retire(manifest) {
    fs.renameSync(this.dir(manifest.id), this.retiredPath(manifest.id, manifest.ownerAccountId));
    syncDir(this.root);
    this.finishRetired(manifest.id, manifest.ownerAccountId);
  }
  recoverRetired(owner) {
    const prefix = this.retiredPrefix(owner);
    let entries;
    try {
      entries = fs.readdirSync(this.rootDir(), { withFileTypes: true });
    } catch (e) {
      if (e.code === "ENOENT") return;
      throw e;
    }
    for (const entry of entries) {
      if (
        entry.isDirectory() &&
        entry.name.startsWith(prefix) &&
        isId(entry.name.slice(prefix.length))
      ) {
        fs.rmSync(path.join(this.root, entry.name), { recursive: true });
        syncDir(this.root);
      }
    }
  }
  remove(id) {
    try {
      fs.rmSync(this.dir(id), { recursive: true });
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
    syncDir(this.root);
  }
}

module.exports = {
  TutorialDraftStorage,
  TutorialError,
  fail,
  isId,
  modelId,
  snapshot,
  exact,
  positive,
  kind,
  validFailure,
  syncDir,
  directory,
};

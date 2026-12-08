const { EventEmitter, once } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const {
  TutorialDraftStorage,
  TutorialError,
  fail,
  isId,
  modelId,
  exact,
  positive,
  kind,
  validFailure,
} = require("./tutorialDraftStorage");

const ok = (payload) => ({ success: true, ...payload });
const errorResult = (error, fallback, stage) => {
  const e = error instanceof TutorialError ? error : new TutorialError(fallback, stage);
  return { success: false, code: e.code, ...(e.stage && { stage: e.stage }) };
};
function validRun(r) {
  return (
    exact(r, r?.override === undefined ? ["draftId", "mode"] : ["draftId", "mode", "override"]) &&
    isId(r.draftId) &&
    ["retry", "basic"].includes(r.mode) &&
    (r.override === undefined ||
      (r.mode === "retry" &&
        exact(r.override, ["stage", "modelId"]) &&
        ["transcribe", "write"].includes(r.override.stage) &&
        modelId(r.override.modelId)))
  );
}

// Integration callbacks, all main-process only:
//   lookupPublication(id,owner) -> {state:"absent"|"removed"} or
//     {state:"live"|"tombstoned",noteId}. Throw on an unavailable DB.
//   generate(ctx) -> checkpointTranscript({text,segments:[{start,end,text}],
//     basicMarkdown}) and checkpointOutput({markdown,resultKind,images:[file]}).
//     Segment times are milliseconds. Set phase to writing before the writer.
//   validateModel({stage,modelId}, manifest, signal) -> permitted AND installed.
//   publish(ctx) -> {noteId,resultKind} after the private package, DB binding
//     and enabled mirror are durable. It also handles a live binding on replay.
//   resolveExport(noteId,owner) -> verified scoped package UUID or null.
//   hasVerifiedPackage(manifest,output) -> true only for a verified package
//     with identical final content; consulted for missing staged inputs.
//   discardUnpublished(id,owner,assertCurrent) -> verified private cleanup.
// Lookup, resolveExport and hasVerifiedPackage are synchronous. Generation,
// model validation, publication and discardUnpublished may return promises.
// Synchronous manifest writes, scope reads and binding lookups keep ownership
// checks adjacent to mutations. Inference and publication may yield; their
// context guard must be called immediately before each externally visible write.
class TutorialDrafts {
  constructor({
    root,
    getOwner,
    isRotating = () => false,
    claimedOwner,
    restoreLegacyCaptureWarning,
    settled,
    lookupPublication = () => ({ state: "absent" }),
    generate,
    publish,
    validateModel,
    hasVerifiedPackage,
    discardUnpublished,
    resolveExport,
    readImage,
    showDirectory,
    changed = () => {},
    diagnose = () => {},
  }) {
    this.storage = new TutorialDraftStorage(root);
    Object.assign(this, {
      getOwner,
      isRotating,
      claimedOwner,
      restoreLegacyCaptureWarning,
      settled,
      lookupPublication,
      generate,
      publish,
      validateModel,
      hasVerifiedPackage,
      discardUnpublished,
      resolveExport,
      readImage,
      showDirectory,
      diagnose,
    });
    this.changed = () => {
      // The committing window may already be gone. Delivery is never part of
      // the commit/ack boundary; every newly attached window reads main again.
      try {
        changed();
      } catch {
        diagnose(null, "invalidation_failed");
      }
    };
    this.pauses = new Set();
    this.operations = new Map();
    this.scopeEvents = new EventEmitter();
    this.unsealed = new Set();
    this.discarded = new Map();
    this.generationId = null;
  }
  manifest(id) {
    const manifest = this.storage.manifest(id);
    return this.resolveClaim(manifest);
  }
  resolveClaim(manifest) {
    if (manifest.ownerAccountId === null && this.claimedOwner) {
      manifest.ownerAccountId = this.claimedOwner(manifest.id) ?? null;
    }
    return manifest;
  }
  owned(id, owner) {
    if (owner === undefined || this.unsealed.has(id)) fail("not_found");
    let manifest;
    try {
      manifest = this.manifest(id);
    } catch (e) {
      if (e.code === "ENOENT" || e instanceof SyntaxError || e instanceof TutorialError)
        fail("not_found");
      throw e;
    }
    if (manifest.ownerAccountId !== owner || manifest.phase === "completed") fail("not_found");
    return manifest;
  }
  binding(manifest) {
    const binding = this.lookupPublication(manifest.id, manifest.ownerAccountId);
    if (binding?.state === "removed" || binding?.state === "absent") return binding;
    if ((binding?.state === "live" || binding?.state === "tombstoned") && positive(binding.noteId))
      return binding;
    fail("note_save_failed", "save");
  }
  progress(manifest, binding = this.binding(manifest)) {
    const transcript = this.storage.artifact(manifest, "transcript.json");
    const output = this.storage.artifact(manifest, "output.json");
    // Reconcile transient file/deletion verdicts from current inputs and DB.
    let failure = ["input_missing", "note_deleted"].includes(manifest.failure?.code)
      ? null
      : manifest.failure;
    if (
      binding.state === "removed" ||
      binding.state === "tombstoned" ||
      (manifest.noteId !== null && binding.state === "absent")
    )
      failure = { stage: "save", code: "note_deleted" };
    else if (binding.state === "live")
      failure =
        manifest.failure?.stage === "export" && manifest.failure.code !== "note_deleted"
          ? manifest.failure
          : null;
    else {
      // A valid transcript supplies narration; final output needs only its
      // referenced originals. A bound note resumes its existing package.
      const files = output ? output.images : manifest.events.map((e) => e.file);
      try {
        if (
          !transcript &&
          !output &&
          fs.statSync(this.storage.input(manifest.id, manifest.audioFile)).size !==
            manifest.audioBytes
        )
          fail("input_missing", "save");
        for (const file of files) {
          if (!fs.statSync(this.storage.input(manifest.id, file)).size)
            fail("input_missing", "save");
        }
      } catch {
        // A crash between package rename and DB insertion may leave the
        // verified package as the source of these same final image bytes.
        if (!output || this.hasVerifiedPackage?.(manifest, output) !== true)
          failure = { stage: "save", code: "input_missing" };
      }
    }
    return { binding, transcript, output, failure };
  }
  actions(manifest, progress, busy) {
    const { binding, transcript, output, failure } = progress;
    const actions = [];
    if (!busy) {
      if (!["input_missing", "note_deleted"].includes(failure?.code)) {
        actions.push("retry");
        if (
          !output &&
          binding.state === "absent" &&
          manifest.phase !== "exporting" &&
          !manifest.publicationStarted
        ) {
          if (failure?.stage === "transcribe") actions.push("chooseTranscriber");
          if (failure?.code === "writer_model_missing") actions.push("chooseWriter");
          if (transcript) actions.push("saveBasic");
        }
      }
      actions.push("discard");
    }
    if (binding.state === "live") actions.push("openNote");
    return actions;
  }
  summary(manifest, progress) {
    const { binding, transcript, failure } = progress;
    const busy = this.operations.has(manifest.id);
    return {
      id: manifest.id,
      title: manifest.title,
      startedAtMs: manifest.startedAtMs,
      stoppedAtMs: manifest.stoppedAtMs,
      durationMs: manifest.durationMs,
      bytes: this.storage.bytes(manifest.id),
      phase: binding.state === "live" ? "exporting" : manifest.phase,
      failure,
      hasTranscript: !!transcript,
      recordingInterrupted: manifest.recordingInterrupted === true,
      screenshotsIncomplete: manifest.screenshotsIncomplete === true,
      noteId: binding.state === "live" ? binding.noteId : null,
      busy,
      actions: this.actions(manifest, progress, busy),
    };
  }
  list() {
    try {
      const owner = this.getOwner();
      if (owner === undefined) fail("not_found");
      const drafts = [];
      for (const id of this.storage.ids()) {
        if (this.unsealed.has(id)) continue;
        let manifest;
        try {
          manifest = this.storage.manifest(id);
        } catch (e) {
          if (e.code !== "ENOENT") this.diagnose(id, "invalid_manifest");
          continue;
        }
        this.resolveClaim(manifest);
        if (
          manifest.ownerAccountId !== owner ||
          manifest.phase === "completed" ||
          manifest.phase === "discarded"
        )
          continue;
        // A failed DB read must not masquerade as an absent row or empty list.
        const binding = this.binding(manifest);
        try {
          drafts.push(this.summary(manifest, this.progress(manifest, binding)));
        } catch {
          this.diagnose(id, "unreadable_draft");
        }
      }
      drafts.sort((a, b) => b.stoppedAtMs - a.stoppedAtMs || a.id.localeCompare(b.id));
      return ok({ drafts });
    } catch (e) {
      return errorResult(e, "note_save_failed", "save");
    }
  }
  // Called after DB/account setup and on account changes, never runs inference.
  recover() {
    const pending = [];
    try {
      const owner = this.getOwner();
      if (owner === undefined) return Promise.resolve([]);
      this.storage.recoverRetired(owner);
      for (const id of this.storage.ids()) {
        if (this.operations.has(id) || this.unsealed.has(id)) continue;
        try {
          const manifest = this.manifest(id);
          if (manifest.ownerAccountId !== this.getOwner()) continue;
          if (manifest.phase === "completed") this.retire(manifest);
          if (manifest.phase === "discarded")
            pending.push(
              Promise.resolve(this.discard({ draftId: id })).then((result) => {
                if (!result.success) this.diagnose(id, "cleanup_pending");
              })
            );
        } catch (e) {
          if (e.code !== "ENOENT") this.diagnose(id, "recovery_skipped");
        }
      }
    } catch {
      this.diagnose(null, "recovery_failed");
    }
    return Promise.allSettled(pending);
  }
  scopeChanged() {
    const owner = this.getOwner();
    for (const op of this.operations.values()) if (op.owner !== owner) op.controller.abort();
    this.scopeEvents.emit("change");
    this.recover();
    this.changed();
  }
  // An admitted operation keeps its slot through renewal. Account departure
  // and erasure abort the signal even if the original owner later returns.
  async waitForOwner(owner, signal) {
    while (!signal.aborted && this.isRotating(owner)) {
      try {
        await once(this.scopeEvents, "change", { signal });
      } catch {
        fail("not_found");
      }
    }
    if (signal.aborted || this.getOwner() !== owner) fail("not_found");
  }
  isPaused(owner) {
    return [...this.pauses].some((pause) => pause.owner === undefined || pause.owner === owner);
  }
  // T4 wraps the account erase (owner) or reset (undefined) in this barrier.
  // Capture retirement and database/storage deletion run inside work().
  async withOperationsPaused(owner, work) {
    const pause = { owner };
    this.pauses.add(pause);
    try {
      await this.cancelAndDrain(owner);
      return await work();
    } finally {
      this.pauses.delete(pause);
      this.changed();
    }
  }
  async cancelAndDrain(owner) {
    const pending = [];
    for (const op of this.operations.values()) {
      if (owner === undefined || op.owner === owner) {
        op.controller.abort();
        pending.push(op.promise);
      }
    }
    await Promise.allSettled(pending);
  }
  lock(id, key, owner, generation, work) {
    if (this.isPaused(owner)) return { success: false, code: "busy" };
    const prior = this.operations.get(id);
    if (prior) {
      if (prior.owner !== owner) return { success: false, code: "not_found" };
      return prior.key === key && !prior.controller.signal.aborted
        ? prior.promise
        : { success: false, code: "busy" };
    }
    if (generation && this.generationId) return { success: false, code: "busy" };
    const controller = new AbortController();
    const guard = (allowRotation = generation) => {
      if (
        this.operations.get(id)?.controller !== controller ||
        controller.signal.aborted ||
        (this.getOwner() !== owner && !(allowRotation && this.isRotating(owner)))
      )
        fail("not_found");
    };
    if (generation) this.generationId = id;
    const promise = Promise.resolve()
      .then(async () => {
        await this.waitForOwner(owner, controller.signal);
        guard();
        return work(guard, controller.signal);
      })
      .catch((e) => errorResult(e, generation ? "note_save_failed" : "discard_failed"))
      .finally(() => {
        this.operations.delete(id);
        if (generation) this.generationId = null;
        this.settled?.(id);
        this.changed();
      });
    this.operations.set(id, { owner, key, controller, promise });
    this.changed();
    return promise;
  }
  run(request) {
    return this.runForOwner(request);
  }
  // An explicit Stop already admitted under this owner can finish sealing
  // during rotation. Its first attempt waits in the same lock as a Retry.
  runForOwner(request, ownerAtStop) {
    try {
      if (!validRun(request)) fail("invalid_request");
      const { draftId: id, mode, override } = request;
      const current = this.getOwner();
      const owner = ownerAtStop === undefined ? current : ownerAtStop;
      if (current !== owner && !this.isRotating(owner)) fail("not_found");
      const manifest = this.owned(id, owner);
      if (manifest.phase === "discarded") fail("not_found");
      return this.lock(
        id,
        [mode, override?.stage, override?.modelId].join(":"),
        owner,
        true,
        (guard, signal) => this.attempt(manifest, request, guard, signal)
      );
    } catch (e) {
      return errorResult(e, "note_save_failed", "save");
    }
  }
  async attempt(manifest, { mode, override }, guard, signal) {
    const progress = this.progress(manifest);
    const actions = this.actions(manifest, progress, false);
    if (!actions.includes("retry")) fail(progress.failure.code, progress.failure.stage);
    if (mode === "basic" && !actions.includes("saveBasic")) fail("invalid_request");
    const update = (patch) => {
      guard();
      const next = { ...manifest, ...patch };
      this.storage.putManifest(next);
      Object.assign(manifest, next);
      this.changed();
    };
    let { transcript, output, binding } = progress;
    if (override) {
      if (!actions.includes(override.stage === "write" ? "chooseWriter" : "chooseTranscriber"))
        fail("invalid_request");
      const allowed = await this.validateModel?.(override, manifest, signal);
      await this.waitForOwner(manifest.ownerAccountId, signal);
      guard();
      if (allowed !== true)
        fail(
          override.stage === "write" ? "writer_model_missing" : "transcription_model_missing",
          override.stage
        );
      const field = override.stage === "write" ? "writerModel" : "whisperModel";
      if (this.binding(manifest).state !== "absent") fail("invalid_request");
      update({ settings: { ...manifest.settings, [field]: override.modelId }, failure: null });
      transcript = this.storage.artifact(manifest, "transcript.json");
      output = this.storage.artifact(manifest, "output.json");
    }
    const ctx = {
      manifest: manifest,
      transcript,
      output,
      binding,
      mode,
      signal,
      assertCurrent: guard,
      waitForOwner: () => this.waitForOwner(manifest.ownerAccountId, signal),
      inputPath: (file) => {
        guard();
        if (file !== manifest.audioFile && !manifest.events.some((e) => e.file === file))
          fail("invalid_request");
        return this.storage.input(manifest.id, file);
      },
      setPhase: (phase) => {
        if (!["transcribing", "writing"].includes(phase)) fail("invalid_request");
        update({ phase, failure: null });
      },
      checkpointTranscript: (body) => {
        guard();
        ctx.transcript = this.storage.putArtifact(manifest, "transcript.json", body);
        this.changed();
      },
      checkpointOutput: (body) => {
        guard();
        ctx.output = this.storage.putArtifact(manifest, "output.json", {
          ...body,
          // Keep final publication self-contained even if the older transcript
          // checkpoint later becomes unreadable before the first note insert.
          transcriptText: ctx.transcript?.text,
        });
        this.changed();
      },
    };
    try {
      if (!output && binding.state === "absent") {
        ctx.setPhase(transcript ? "writing" : "transcribing");
        if (!transcript && manifest.audioBytes === 44) fail("no_speech", "transcribe");
        if (!transcript && !manifest.settings.whisperModel)
          fail("transcription_model_missing", "transcribe");
        if (!this.generate)
          fail(
            transcript ? "writing_failed" : "transcription_failed",
            transcript ? "write" : "transcribe"
          );
        await this.generate(ctx);
        guard();
        if (!ctx.output) fail("note_save_failed", "save");
      }
      await ctx.waitForOwner();
      update({ phase: "exporting", publicationStarted: true, failure: null });
      ctx.binding = this.binding(manifest);
      if (
        ["tombstoned", "removed"].includes(ctx.binding.state) ||
        (binding.state === "live" && ctx.binding.state !== "live")
      )
        fail("note_deleted", "save");
      if (!this.publish) fail("note_save_failed", "save");
      // A completed inference may checkpoint privately during renewal.
      // Publication and its callbacks require the currently bound owner.
      const result = await this.publish({ ...ctx, assertCurrent: () => guard(false) });
      await ctx.waitForOwner();
      guard();
      const live = this.binding(manifest);
      if (live.state !== "live" || live.noteId !== result?.noteId || !kind(result?.resultKind))
        fail(live.state === "absent" ? "note_save_failed" : "note_deleted", "save");
      update({
        phase: "completed",
        noteId: live.noteId,
        resultKind: result.resultKind,
        failure: null,
      });
      try {
        this.retire(manifest);
      } catch {
        this.diagnose(manifest.id, "cleanup_pending");
      }
      return ok({ noteId: live.noteId, resultKind: result.resultKind });
    } catch (e) {
      guard();
      const failure =
        e instanceof TutorialError && validFailure(e)
          ? { stage: e.stage, code: e.code }
          : { stage: "save", code: "note_save_failed" };
      update({ failure });
      // Keep the stable checkpoint code. The run receipt and local diagnostic
      // distinguish a full context from a writer that hit its output allowance.
      if (
        failure.code === "writing_failed" &&
        ["writer_context_limit", "writer_output_limit"].includes(e.reason)
      ) {
        this.diagnose(manifest.id, e.reason);
        return { success: false, ...failure, reason: e.reason };
      }
      return { success: false, ...failure };
    }
  }
  async cleanDiscard(manifest, guard) {
    const binding = this.binding(manifest);
    if (binding.state === "absent" && manifest.noteId === null)
      await this.discardUnpublished?.(manifest.id, manifest.ownerAccountId, guard);
    guard();
    this.retire(manifest);
    this.discarded.set(manifest.id, manifest.ownerAccountId);
  }
  retire(manifest) {
    // A surviving draft may be the last evidence of a missed screenshot on
    // upgrade. Resolve the old binding before removing that evidence.
    if (manifest.screenshotsIncomplete === true)
      this.restoreLegacyCaptureWarning?.(manifest.id, manifest.ownerAccountId);
    this.storage.retire(manifest);
  }
  discard(request) {
    try {
      if (!exact(request, ["draftId"]) || !isId(request.draftId)) fail("invalid_request");
      const id = request.draftId,
        owner = this.getOwner();
      if (this.discarded.has(id) && this.discarded.get(id) === owner) return ok();
      if (owner === undefined) fail("not_found");
      if (this.storage.hasRetired(id, owner)) {
        this.storage.finishRetired(id, owner);
        this.discarded.set(id, owner);
        return ok();
      }
      const manifest = this.owned(id, owner);
      return this.lock(id, "discard", owner, false, async (guard) => {
        this.binding(manifest); // Do not retire anything on a failed/ambiguous DB lookup.
        this.storage.putManifest({ ...manifest, phase: "discarded" });
        await this.cleanDiscard(manifest, guard);
        return ok();
      });
    } catch (e) {
      return errorResult(e, "discard_failed");
    }
  }
  canReveal(request) {
    try {
      if (!exact(request, ["noteId"]) || !positive(request.noteId)) fail("invalid_request");
      return ok({ canReveal: isId(this.resolveExport(request.noteId, this.getOwner())) });
    } catch (e) {
      return errorResult(e, "export_failed", "export");
    }
  }
  async reveal(request) {
    try {
      if (!exact(request, ["noteId"]) || !positive(request.noteId)) fail("invalid_request");
      const owner = this.getOwner();
      if (owner === undefined) fail("not_found");
      // T4 resolves the verified snapshot for the current visible, owned note.
      const id = this.resolveExport?.(request.noteId, owner);
      if (!isId(id)) fail("not_found");
      let manifest;
      try {
        manifest = this.manifest(id);
      } catch (e) {
        if (e.code !== "ENOENT") fail("not_found");
      }
      if (manifest && !["completed", "discarded"].includes(manifest.phase)) fail("not_found");
      const root = path.join(path.dirname(this.storage.root), "tutorial-exports");
      const dir = path.join(root, id);
      if (!fs.lstatSync(root).isDirectory() || !fs.lstatSync(dir).isDirectory()) fail("not_found");
      if (await this.showDirectory(dir)) fail("export_failed", "export");
      return ok();
    } catch (e) {
      return errorResult(e, "export_failed", "export");
    }
  }
}
module.exports = { TutorialDrafts, TutorialError, ok, errorResult };

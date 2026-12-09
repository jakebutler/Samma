const path = require("node:path");
const { randomUUID } = require("node:crypto");
const sessionApi = require("./tutorialSession");
const { snapshot, isId } = require("./tutorialDraftStorage");
const { ok } = require("./tutorialDrafts");

const failure = (code) => ({ success: false, code });
class TutorialRecorder {
  constructor({ drafts, access, listener, capture, notify, warningStore }) {
    Object.assign(this, { drafts, access, listener, capture, notify, warningStore });
    this.sealed = new Map();
    this.live = null;
    this.quitting = false;
  }
  start(settings, sender) {
    if (!snapshot(settings)) return failure("invalid_request");
    const owner = this.drafts.getOwner();
    if (owner === undefined) return failure("not_found");
    if (this.live || this.quitting) return failure("busy");
    const access = this.access();
    if (!access.granted) return failure("screen_recording");
    if (access.needsRelaunch) return failure("needs_relaunch");
    if (this.drafts.isPaused(owner)) return failure("busy");
    const id = randomUUID();
    let dir;
    try {
      dir = this.drafts.storage.create(id, owner);
      const session = sessionApi.startTutorialSession({
        id,
        audioPath: path.join(dir, "narration.wav"),
      });
      const live = { session, owner, sender, settings, dir, state: "starting" };
      this.live = live;
      this.drafts.unsealed.add(id);
      const lost = () => this.lost(live);
      // did-start-navigation also fires for fragments/subframes. Only a new
      // main-frame document destroys this recorder's worklet.
      const navigating = ({ isMainFrame, isSameDocument }) => {
        if (isMainFrame && !isSameDocument) lost();
      };
      sender.on("destroyed", lost);
      sender.on("render-process-gone", lost);
      sender.on("did-start-navigation", navigating);
      live.detach = () => {
        sender.off("destroyed", lost);
        sender.off("render-process-gone", lost);
        sender.off("did-start-navigation", navigating);
      };
      this.drafts.changed();
      return ok({ id, startedAt: session.startedAt });
    } catch {
      if (dir) {
        try {
          this.drafts.storage.remove(id);
        } catch {
          /* Preserve residual staging. */
        }
      }
      this.drafts.unsealed.delete(id);
      this.live = null;
      return failure("start_failed");
    }
  }
  current(id, sender, draining = false) {
    const live = this.live;
    if (!live || live.session.id !== id || (sender && live.sender !== sender)) return null;
    const owner = this.drafts.getOwner();
    // Let the *existing microphone sender* drain during bearer renewal. All
    // discovery and draft access still require a validated account binding.
    if (
      draining &&
      !live.scopeDeparted &&
      sender === live.sender &&
      this.drafts.isRotating(live.owner)
    )
      return live;
    return owner === live.owner ? live : null;
  }
  begin(id, sender) {
    const live = this.current(id, sender);
    if (!live || live.state !== "starting") return failure("not_found");
    live.session.startedAt = Date.now();
    live.state = "recording";
    this.listener.start({
      capture: (at, clockMs) => this.shot(id, "click", at, undefined, clockMs),
      onFallback: (reason) => {
        // Listener health belongs to this session even while its bearer is
        // being renewed. Only a bound account may receive the notification.
        if (this.live !== live || live.endedAt !== undefined) return;
        live.clickFallback = reason;
        if (this.current(id) === live)
          this.notify("tutorial-click-fallback", { sessionId: id, reason });
      },
    });
    this.drafts.changed();
    return ok({ startedAt: live.session.startedAt, clickFallback: live.clickFallback ?? null });
  }
  endCapture(live) {
    live.endedAt ??= Date.now();
    this.listener.stop();
  }
  end(id, sender) {
    const live = this.current(id, sender, true);
    if (!live || live.state !== "recording") return failure("not_found");
    this.endCapture(live);
    return ok();
  }
  async shot(id, source, at, sender, clockMs) {
    const live = this.live;
    if (!live || live.session.id !== id || live.state !== "recording" || live.endedAt !== undefined)
      return failure("not_found");
    if (!this.current(id)) {
      // Keep a warning for native clicks, the global hotkey and the original
      // recorder window. Do not read the display until ownership is confirmed.
      if ((!sender || sender === live.sender) && this.drafts.isRotating(live.owner))
        live.screenshotsIncomplete = true;
      return failure("not_found");
    }
    const result = await sessionApi.captureSessionScreenshot(
      live.session,
      { source, at, clockMs },
      (options) =>
        this.capture({
          ...options,
          checkDestination: () => {
            if (this.drafts.storage.dir(id) !== path.dirname(options.filePath))
              throw Error("Invalid destination");
          },
        })
    );
    if (!result.success) {
      if (this.current(id) === live)
        this.notify("tutorial-capture-failed", { sessionId: id, reason: "capture_failed" });
      return failure("capture_failed");
    }
    return ok({ t: result.t });
  }
  audio(id, pcm, sender) {
    const live = this.current(id, sender, true);
    if (!live || live.state !== "recording") return failure("not_found");
    if (!sessionApi.isSessionAudio(pcm)) return failure("invalid_request");
    try {
      sessionApi.appendSessionAudio(live.session, pcm);
      return ok();
    } catch {
      return failure("audio_capture_failed");
    }
  }
  status(sender) {
    const owner = this.drafts.getOwner();
    if (owner === undefined) return failure("not_found");
    const warning = this.warningStore?.pendingTutorialCaptureWarning(owner);
    const notice = warning ? { captureWarningId: warning } : {};
    const live = this.live;
    if (!live || live.owner !== owner)
      return ok({ state: "idle", sessionId: null, canRetrySave: false, ...notice });
    return ok({
      ...notice,
      ownsCapture: sender === live.sender,
      state: live.state,
      sessionId: live.session.id,
      startedAt: live.session.startedAt,
      canRetrySave: live.state === "saveFailed",
      clickFallback: live.clickFallback ?? null,
      screenshotsIncomplete:
        !!live.screenshotsIncomplete || live.session.captureFailures.length > 0,
    });
  }
  dismissWarning(id) {
    if (!isId(id)) return failure("invalid_request");
    const owner = this.drafts.getOwner();
    if (owner === undefined || !this.warningStore?.dismissTutorialCaptureWarning(id, owner))
      return failure("not_found");
    this.drafts.changed();
    return ok();
  }
  release(live) {
    live.detach();
    this.drafts.unsealed.delete(live.session.id);
    if (this.live === live) this.live = null;
  }
  stop(id, settings, sender) {
    if (!isId(id) || !snapshot(settings)) return failure("invalid_request");
    if (this.sealed.get(id) === this.drafts.getOwner() && this.sealed.has(id))
      return ok({ draftId: id });
    const live = this.current(id, sender, true) ?? this.current(id);
    if (
      !live ||
      (this.drafts.getOwner() === undefined && live.state !== "recording" && !live.pending) ||
      (live.sender !== sender && live.state !== "saveFailed" && !live.pending)
    )
      return failure("not_found");
    if (!["recording", "stopping", "saveFailed"].includes(live.state)) return failure("busy");
    // Admission above belongs to this invocation. Its receipt only confirms
    // the supplied session ID reached disk. Every subsequent call checks scope again.
    return this.seal(live, settings, this.quitting ? "quit" : "explicit");
  }
  seal(live, settings, reason) {
    if (live.pending) return live.pending;
    const id = live.session.id;
    live.finalSettings ??= settings;
    if (live.reason === "quit" && live.state === "saveFailed" && reason === "explicit")
      live.reason = "explicit";
    else live.reason ??= reason;
    this.endCapture(live);
    live.state = "stopping";
    live.pending = sessionApi
      .finishSession(live.session, live.endedAt)
      .then((record) => {
        this.drafts.storage.seal(
          {
            ...record,
            screenshotsIncomplete:
              !!live.screenshotsIncomplete || record.captureFailures.length > 0,
          },
          live.owner,
          live.finalSettings,
          live.reason === "interrupted"
        );
        return ok({ draftId: id });
      })
      .catch(() => {
        live.state = "saveFailed";
        live.pending = null;
        return failure("stop_save_failed");
      })
      .then((result) => {
        if (result.success) {
          this.sealed.set(id, live.owner);
          this.release(live);
          if (!this.quitting && !live.scopeDeparted && live.reason === "explicit")
            void this.drafts.runForOwner({ draftId: id, mode: "retry" }, live.owner);
        }
        live.quitDone?.(result);
        this.drafts.changed();
        return result;
      });
    return live.pending;
  }
  async abortStart(id, sender) {
    // The sender that allocated this empty session must be able to release
    // it if Begin is refused while its account binding is being renewed.
    const live = this.current(id, sender, true);
    if (
      !live ||
      live.pending ||
      !["starting", "recording"].includes(live.state) ||
      live.session.writer.dataBytes
    )
      return failure("invalid_request");
    return this.abortEmpty(live);
  }
  abortEmpty(live) {
    live.state = "aborting";
    this.endCapture(live);
    live.pending = sessionApi
      .abortSessionStart(live.session)
      .then(() => {
        this.drafts.storage.remove(live.session.id);
        return ok();
      })
      .catch(() => failure("discard_failed"))
      .then((result) => {
        this.release(live);
        live.quitDone?.(result);
        this.drafts.changed();
        return result;
      });
    return live.pending;
  }
  abandon(id) {
    if (!isId(id)) return failure("invalid_request");
    const live = this.current(id);
    if (!live) return failure("not_found");
    if (live.state !== "saveFailed" || live.pending) return failure("busy");
    try {
      live.session.writer.close();
      this.drafts.storage.remove(id);
      this.release(live);
      this.drafts.changed();
      return ok();
    } catch {
      return failure("discard_failed");
    }
  }
  lost(live = this.live) {
    if (!live || live !== this.live || live.state === "saveFailed" || live.pending) return;
    if (live.state === "starting") return this.abortEmpty(live);
    return this.seal(live, live.settings, "interrupted");
  }
  scopeChanged() {
    const live = this.live;
    if (live && live.owner !== this.drafts.getOwner()) {
      live.scopeDeparted = true;
      this.lost(live);
    }
    this.drafts.scopeChanged();
  }
  // T4 calls this inside drafts.withOperationsPaused before erasing files.
  async drainForErase(owner) {
    const live = this.live;
    if (!this.drafts.isPaused(owner)) throw Error("Tutorial operations must be paused for erasure");
    if (live && (owner === undefined || live.owner === owner)) {
      live.scopeDeparted = true;
      if (live.pending) await live.pending;
      else if (live.state !== "saveFailed") await this.lost(live);
      if (this.live === live) {
        live.session.writer.close();
        // Start persisted the owner before media acquisition. Even a failed
        // seal is included in the journal alongside the account's DB deletion.
        this.release(live);
      }
    }
    for (const [id, scope] of this.sealed) {
      if (owner === undefined || scope === owner) this.sealed.delete(id);
    }
  }
  async prepareQuit() {
    this.quitting = true;
    const live = this.live;
    let result = ok();
    if (live) {
      if (live.pending) result = await live.pending;
      else if (live.state === "saveFailed") result = await this.seal(live, live.settings, "quit");
      else if (live.state === "starting" || live.sender.isDestroyed())
        result = await this.lost(live);
      else {
        live.quitWait ??= new Promise((resolve) => {
          // The window can remain alive while its renderer is unresponsive.
          // Keep the received PCM and mark the draft interrupted in that case.
          const timer = setTimeout(() => void this.lost(live), 10_000);
          live.quitDone = (result) => {
            clearTimeout(timer);
            resolve(result);
          };
        });
        if (!live.quitRequested) {
          live.quitRequested = true;
          try {
            live.sender.send("tutorial-flush-requested", { sessionId: live.session.id });
          } catch {
            void this.lost(live);
          }
        }
        result = await live.quitWait;
      }
    }
    if (!result.success) {
      this.quitting = false;
      if (live) {
        live.quitWait = null;
        live.quitRequested = false;
        live.quitDone = null;
      }
    }
    return result;
  }
}
module.exports = { TutorialRecorder };

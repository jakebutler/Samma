const { exact } = require("./tutorialDraftStorage");

function registerTutorialIpc(ipcMain, recorder, drafts) {
  const captureHandler = (channel, keys, fn) =>
    ipcMain.handle(channel, (event, r) =>
      exact(r, keys) ? fn(r, event.sender) : { success: false, code: "invalid_request" }
    );
  captureHandler("tutorial-session-start", ["settings"], (r, sender) =>
    recorder.start(r.settings, sender)
  );
  captureHandler("tutorial-capture-begin", ["sessionId"], (r, sender) =>
    recorder.begin(r.sessionId, sender)
  );
  captureHandler("tutorial-capture-end", ["sessionId"], (r, sender) =>
    recorder.end(r.sessionId, sender)
  );
  captureHandler("tutorial-session-audio", ["sessionId", "pcmChunk"], (r, sender) =>
    recorder.audio(r.sessionId, r.pcmChunk, sender)
  );
  captureHandler("tutorial-session-capture", ["sessionId", "source"], (r, sender) =>
    r.source === "manual"
      ? recorder.shot(r.sessionId, "manual", undefined, sender)
      : { success: false, code: "invalid_request" }
  );
  captureHandler("tutorial-session-stop", ["sessionId", "settings"], (r, sender) =>
    recorder.stop(r.sessionId, r.settings, sender)
  );
  captureHandler("tutorial-session-abort-start", ["sessionId"], (r, sender) =>
    recorder.abortStart(r.sessionId, sender)
  );
  captureHandler("tutorial-session-abandon", ["sessionId"], (r) => recorder.abandon(r.sessionId));
  ipcMain.handle("tutorial-session-status", (event) => recorder.status(event.sender));
  captureHandler("tutorial-dismiss-capture-warning", ["draftId"], (r) =>
    recorder.dismissWarning(r.draftId)
  );
  ipcMain.handle("tutorial-draft-list", () => drafts.list());
  ipcMain.handle("tutorial-draft-run", (_e, r) => drafts.run(r));
  ipcMain.handle("tutorial-draft-discard", (_e, r) => drafts.discard(r));
  ipcMain.handle("tutorial-read-image", (_e, r) => drafts.readImage(r));
  ipcMain.handle("tutorial-can-reveal-export", (_e, r) => drafts.canReveal(r));
  ipcMain.handle("tutorial-reveal-export", (_e, r) => drafts.reveal(r));
}
module.exports = { registerTutorialIpc };

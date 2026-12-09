import { create } from "zustand";
import { getSettings, selectResolvedNoteFormatting, useSettingsStore } from "./settingsStore";
import logger from "../utils/logger";
import { createTutorialPcmClock, tutorialPcmWorkletSource } from "../utils/tutorialPcmWorklet";

import type { TutorialSettings } from "../types/electron";

type TutorialStatus = "idle" | "starting" | "recording" | "stopping" | "saveFailed";

interface TutorialRecordingState {
  status: TutorialStatus;
  sessionId: string | null;
  savedDraftId: string | null;
  captureWarningId: string | null;
  ownsCapture: boolean;
  abandon: (confirmedSessionId: string) => Promise<void>;
  startedAt: number | null;
  // Why click capture is not available this session ("accessibility",
  // "unavailable") — the spec's say-so fallback, surfaced in the UI.
  clickFallback: string | null;
  captureCount: number;
  narrationIncomplete: boolean;
  screenshotsIncomplete: boolean;
  error: string | null;
  start: () => Promise<boolean>;
  capture: (source: "manual") => Promise<void>;
  stopAndGenerate: () => Promise<void>;
  handleToggleRequested: () => Promise<void>;
  dismissNotices: () => void;
}

interface MicCapture {
  sessionId: string;
  stream: MediaStream;
  context: AudioContext | null;
  node: AudioWorkletNode | null;
  pendingAudio: Set<Promise<void>>;
  audioFailed: boolean;
  flushed: boolean;
  acknowledgeFlush?: () => void;
}

let workletUrl: string | null = null;
let micCapture: MicCapture | null = null;
let cleanupListenersBound = false;
let stopSettings: TutorialSettings | null = null;
let scopeVersion = 0;
let quitFlushId: string | null = null;
let refreshVersion = 0;
let localStopId: string | null = null;
let knownAccount: string | null | undefined;
const idle = {
  status: "idle" as const,
  sessionId: null,
  startedAt: null,
  ownsCapture: false,
  clickFallback: null,
};

async function refreshRecorder(): Promise<void> {
  const version = ++refreshVersion;
  const result = await window.electronAPI.tutorialSessionStatus?.().catch(() => null);
  if (!result?.success || version !== refreshVersion) return;
  const state = useTutorialRecordingStore.getState();
  if (localStopId) return;
  if (result.state === "idle") {
    if (state.status === "starting" && !state.sessionId) return;
    if (micCapture) teardownMicCapture(micCapture);
    useTutorialRecordingStore.setState({
      ...idle,
      captureWarningId: result.captureWarningId ?? null,
    });
    return;
  }
  useTutorialRecordingStore.setState({
    status: result.state === "aborting" ? "stopping" : result.state,
    sessionId: result.sessionId,
    startedAt: result.startedAt,
    clickFallback: result.clickFallback,
    captureWarningId: result.captureWarningId ?? null,
    screenshotsIncomplete:
      !!result.screenshotsIncomplete ||
      (state.sessionId === result.sessionId && state.screenshotsIncomplete),
    ownsCapture: result.ownsCapture,
    ...(result.canRetrySave && { error: "stop_failed" }),
  });
}

function teardownMicCapture(capture: MicCapture): void {
  if (micCapture === capture) micCapture = null;
  if (capture.node) capture.node.port.onmessage = null;
  capture.node?.disconnect();
  capture.stream.getTracks().forEach((track) => track.stop());
  void capture.context?.close().catch(() => {});
}

async function flushMicCapture(capture: MicCapture): Promise<void> {
  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Tutorial audio flush timed out")), 5000);
      capture.acknowledgeFlush = () => {
        clearTimeout(timeout);
        resolve();
      };
      capture.node.port.postMessage({ type: "stop" });
    });
  } catch {
    capture.audioFailed = true;
  }
  // Every PCM message sent before the worklet ack has now entered this set.
  // Main's audio writes are synchronous, but invoke acknowledgements are not.
  await Promise.all(capture.pendingAudio);
  teardownMicCapture(capture);
}

export function bindTutorialRecorder(): void {
  if (cleanupListenersBound) return;
  cleanupListenersBound = true;
  const api = window.electronAPI;
  api.onTutorialDraftsChanged?.(() => void refreshRecorder());
  api.onTutorialFlushRequested?.(({ sessionId }) => {
    const state = useTutorialRecordingStore.getState();
    if (state.sessionId !== sessionId) return;
    if (state.status === "starting") quitFlushId = sessionId;
    else void state.stopAndGenerate();
  });
  api.onDatabaseAccountScopeChanged?.(({ accountId }) => {
    if (knownAccount === accountId) return;
    knownAccount = accountId;
    scopeVersion++;
    localStopId = null;
    quitFlushId = null;
    refreshVersion++;
    stopSettings = null;
    if (micCapture) teardownMicCapture(micCapture);
    useTutorialRecordingStore.setState({
      ...idle,
      savedDraftId: null,
      captureWarningId: null,
      error: null,
      captureCount: 0,
      narrationIncomplete: false,
      screenshotsIncomplete: false,
    });
    void refreshRecorder();
  });
  void api
    .getDatabaseAccountScope?.()
    .then((scope) => {
      if (knownAccount === undefined) knownAccount = scope.accountId;
    })
    .catch(() => {});
  void refreshRecorder();
  api.onTutorialClickFallback?.((payload) => {
    const state = useTutorialRecordingStore.getState();
    if (state.sessionId === payload.sessionId) {
      useTutorialRecordingStore.setState({ clickFallback: payload.reason });
    }
  });
  api.onTutorialCaptureFailed?.((payload) => {
    if (useTutorialRecordingStore.getState().sessionId === payload.sessionId) {
      useTutorialRecordingStore.setState({ screenshotsIncomplete: true });
    }
  });
}

function resolveTutorialSettings(): TutorialSettings {
  const settings = getSettings();
  // A configured but forbidden local writer is recoverable. Main checks its
  // policy lease before inference; null would silently publish the basic note.
  const configured = selectResolvedNoteFormatting(useSettingsStore.getState());
  const writer =
    configured.mode === "local" && configured.model
      ? configured
      : selectResolvedNoteFormatting(settings);
  return {
    writerModel: writer.mode === "local" ? writer.model || null : null,
    language:
      settings.preferredLanguage && settings.preferredLanguage !== "auto"
        ? settings.preferredLanguage
        : null,
    whisperModel: settings.whisperModel || null,
  };
}

export const useTutorialRecordingStore = create<TutorialRecordingState>((set, get) => ({
  ...idle,
  savedDraftId: null,
  captureWarningId: null,
  captureCount: 0,
  narrationIncomplete: false,
  screenshotsIncomplete: false,
  error: null,

  start: async () => {
    if (get().status !== "idle") return false;
    bindTutorialRecorder();
    const version = scopeVersion;
    refreshVersion++;
    stopSettings = null;
    set({
      status: "starting",
      error: null,
      savedDraftId: null,
      narrationIncomplete: false,
      screenshotsIncomplete: false,
    });

    // The pre-session permission gate (Phase 3 acceptance item): a grant that
    // lands mid-session leaves capture blank until relaunch, so a session
    // started against a stale grant is wasted. Check first, request only if
    // not yet decided, and refuse with the reason — the UI says which.
    const api = window.electronAPI;
    let access = await api.checkScreenRecordingAccess?.();
    if (access && !access.granted && !access.needsRelaunch && access.status !== "denied") {
      access = await api.requestScreenRecordingAccess?.();
    }
    if (!access || !access.granted || access.needsRelaunch) {
      set({
        status: "idle",
        error: !access?.granted ? "screen_recording" : "needs_relaunch",
      });
      return false;
    }

    if (version !== scopeVersion) return false;
    const startResult = await api
      .tutorialSessionStart?.(resolveTutorialSettings())
      .catch(() => undefined);
    if (version !== scopeVersion) return false;
    if (!startResult) {
      set({ status: "idle", error: "start_failed" });
      return false;
    }
    if (startResult.success === false) {
      set({ status: "idle", error: startResult.code === "busy" ? "active" : startResult.code });
      return false;
    }

    set({
      ownsCapture: true,
      sessionId: startResult.id,
      startedAt: startResult.startedAt,
      clickFallback: startResult.clickFallback ?? null,
    });
    let capture: MicCapture | null = null;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (version !== scopeVersion) {
        stream.getTracks().forEach((track) => track.stop());
        return false;
      }
      capture = {
        sessionId: startResult.id,
        stream,
        context: null,
        node: null,
        pendingAudio: new Set(),
        audioFailed: false,
        flushed: false,
      };
      micCapture = capture;
      const context = new AudioContext({ sampleRate: 16000 });
      capture.context = context;
      if (context.state === "suspended") await context.resume();
      workletUrl ??= URL.createObjectURL(
        new Blob([tutorialPcmWorkletSource], { type: "application/javascript" })
      );
      await context.audioWorklet.addModule(workletUrl);
      const node = new AudioWorkletNode(context, "tutorial-pcm-processor", {
        channelCount: 1,
        channelCountMode: "explicit",
      });
      capture.node = node;
      const ownedCapture = capture;
      const stamp = createTutorialPcmClock(context, api.tutorialCaptureClockSample);
      node.port.onmessage = (event) => {
        if (micCapture !== ownedCapture || ownedCapture.flushed) return;
        if (event.data?.type === "flushed") {
          ownedCapture.flushed = true;
          ownedCapture.acknowledgeFlush?.();
          return;
        }
        if (!(event.data instanceof ArrayBuffer || event.data?.pcm instanceof ArrayBuffer)) return;
        const chunk = Number.isFinite(event.data.frameMs) ? stamp(event.data) : event.data;
        const pending = Promise.resolve()
          .then(() => api.tutorialSessionAudio?.(ownedCapture.sessionId, chunk))
          .then((result) => {
            if (!result?.success) ownedCapture.audioFailed = true;
          })
          .catch(() => {
            ownedCapture.audioFailed = true;
          })
          .finally(() => ownedCapture.pendingAudio.delete(pending));
        ownedCapture.pendingAudio.add(pending);
      };
      // Keep the processor in the rendering graph without playing the mic.
      const silentGain = context.createGain();
      silentGain.gain.value = 0;
      node.connect(silentGain);
      silentGain.connect(context.destination);
      const source = context.createMediaStreamSource(stream);
      const ready = await api.tutorialCaptureBegin(startResult.id);
      if (version !== scopeVersion || !ready.success)
        throw new Error("Tutorial capture unavailable");
      source.connect(node);

      set({
        status: "recording",
        sessionId: startResult.id,
        startedAt: ready.startedAt,
        clickFallback: ready.clickFallback ?? get().clickFallback,
        captureCount: 0,
      });
      if (quitFlushId === startResult.id) {
        quitFlushId = null;
        await get().stopAndGenerate();
      }
      return true;
    } catch {
      logger.error("Tutorial mic capture failed", { code: "mic_unavailable" }, "tutorial");
      if (capture) teardownMicCapture(capture);
      if (version !== scopeVersion) return false;
      await api.tutorialSessionAbortStart?.(startResult.id).catch(() => undefined);
      set({ status: "idle", sessionId: null, startedAt: null, error: "mic_unavailable" });
      return false;
    }
  },

  capture: async (source) => {
    if (get().status !== "recording") return;
    const sessionId = get().sessionId;
    const result = await window.electronAPI.tutorialSessionCapture?.(sessionId, source);
    if (get().sessionId !== sessionId) return;
    if (result?.success) {
      set((state) => ({ captureCount: state.captureCount + 1 }));
    } else {
      set({ screenshotsIncomplete: true });
    }
  },

  stopAndGenerate: async () => {
    if (get().status !== "recording" && get().status !== "saveFailed") return;
    const sessionId = get().sessionId;
    if (!sessionId || (get().status === "recording" && !get().ownsCapture)) return;
    const version = scopeVersion;
    const capture = micCapture;
    localStopId = sessionId;
    stopSettings ??= resolveTutorialSettings();
    set({ status: "stopping", error: get().error === "stop_failed" ? null : get().error });
    if (capture?.sessionId === sessionId) {
      await Promise.all([
        window.electronAPI.tutorialCaptureEnd(sessionId).catch(() => undefined),
        flushMicCapture(capture),
      ]);
      if (capture.audioFailed) set({ narrationIncomplete: true });
    }

    const stopResult = await window.electronAPI
      .tutorialSessionStop?.(sessionId, stopSettings)
      .catch(() => undefined);
    if (version !== scopeVersion) return;
    localStopId = null;
    refreshVersion++;
    if (!stopResult?.success) {
      set({ status: "saveFailed", error: "stop_failed" });
      return;
    }

    stopSettings = null;
    set({ ...idle, savedDraftId: stopResult.draftId });
    // A fast publication may already have invalidated status while Stop was pending.
    void refreshRecorder();
  },

  abandon: async (confirmedSessionId) => {
    if (get().status !== "saveFailed" || get().sessionId !== confirmedSessionId) return;
    localStopId = confirmedSessionId;
    set({ status: "stopping" });
    const result = await window.electronAPI
      .tutorialSessionAbandon({ sessionId: confirmedSessionId })
      .catch(() => null);
    if (get().sessionId !== confirmedSessionId) return;
    localStopId = null;
    refreshVersion++;
    if (!result?.success) {
      set({ status: "saveFailed", error: "discard_failed" });
      return;
    }
    stopSettings = null;
    set({ ...idle, error: null, savedDraftId: null });
  },

  handleToggleRequested: async () => {
    if (get().status === "idle") {
      await get().start();
      return;
    }
    if (get().status === "recording") {
      await get().stopAndGenerate();
    }
  },

  dismissNotices: () => {
    const warningId = get().captureWarningId;
    set({
      error: null,
      clickFallback: null,
      savedDraftId: null,
      narrationIncomplete: false,
      screenshotsIncomplete: false,
    });
    if (warningId) {
      void window.electronAPI
        .tutorialDismissCaptureWarning({ draftId: warningId })
        .then(refreshRecorder)
        .catch(() => {});
    }
  },
}));

// One listener per window, bound once beside the meeting report trigger.
let toggleBound = false;
export function bindTutorialToggle(): void {
  if (toggleBound) return;
  toggleBound = true;
  window.electronAPI.onTutorialToggleRequested?.(() => {
    void useTutorialRecordingStore.getState().handleToggleRequested();
  });
}

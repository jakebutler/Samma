import { create } from "zustand";
import {
  getSettings,
  selectIsCloudNoteFormattingMode,
  selectPolicyEffectiveSettings,
  selectResolvedNoteFormatting,
} from "./settingsStore";
import { usePolicyStore } from "./policyStore";
import logger from "../utils/logger";
import { createTutorialPcmClock, tutorialPcmWorkletSource } from "../utils/tutorialPcmWorklet";

// Tutorial sessions (build spec Pillar 2). The renderer's job is narrow: run
// the pre-session screen-recording gate, capture the narration mic as 16 kHz
// PCM16 chunks and forward them to main (main owns the WAV, the session
// clock, the click tap, and generation), and own stop+generate — from the
// pill and from the tutorial hotkey alike, so the status machine and the
// generation settings always live in one place.

type TutorialStatus = "idle" | "starting" | "recording" | "stopping" | "saveFailed" | "generating";

interface TutorialRecordingState {
  status: TutorialStatus;
  sessionId: string | null;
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

function bindCaptureNotices(): void {
  if (cleanupListenersBound) return;
  cleanupListenersBound = true;
  const api = window.electronAPI;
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

function resolveTutorialSettings(): {
  modelId: string | null;
  language?: string;
  whisperModel?: string;
} {
  const settings = getSettings();
  const effective = selectPolicyEffectiveSettings(settings, usePolicyStore.getState());
  const cloudMode = selectIsCloudNoteFormattingMode(effective);
  const modelId = cloudMode ? null : selectResolvedNoteFormatting(effective).model;
  return {
    modelId: modelId || null,
    language:
      settings.preferredLanguage && settings.preferredLanguage !== "auto"
        ? settings.preferredLanguage
        : undefined,
    whisperModel: settings.whisperModel || undefined,
  };
}

export const useTutorialRecordingStore = create<TutorialRecordingState>((set, get) => ({
  status: "idle",
  sessionId: null,
  startedAt: null,
  clickFallback: null,
  captureCount: 0,
  narrationIncomplete: false,
  screenshotsIncomplete: false,
  error: null,

  start: async () => {
    if (get().status !== "idle") return false;
    set({
      status: "starting",
      error: null,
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

    bindCaptureNotices();
    const startResult = await api.tutorialSessionStart?.().catch(() => undefined);
    if (!startResult) {
      set({ status: "idle", error: "start_failed" });
      return false;
    }
    if (!startResult.success) {
      set({ status: "idle", error: startResult.reason });
      return false;
    }

    set({
      sessionId: startResult.id,
      startedAt: startResult.startedAt,
      clickFallback: startResult.clickFallback ?? null,
    });
    let capture: MicCapture | null = null;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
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
      if (!ready.success) throw new Error("Tutorial capture unavailable");
      source.connect(node);

      set({
        status: "recording",
        sessionId: startResult.id,
        startedAt: ready.startedAt,
        clickFallback: ready.clickFallback ?? get().clickFallback,
        captureCount: 0,
      });
      return true;
    } catch (error) {
      logger.error("Tutorial mic capture failed", { error: (error as Error).message }, "tutorial");
      if (capture) teardownMicCapture(capture);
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
    const capture = micCapture;
    set({ status: "stopping", error: get().error === "stop_failed" ? null : get().error });
    if (capture?.sessionId === sessionId) {
      await Promise.all([
        window.electronAPI.tutorialCaptureEnd(sessionId).catch(() => undefined),
        flushMicCapture(capture),
      ]);
      if (capture.audioFailed) set({ narrationIncomplete: true });
    }

    const stopResult = await window.electronAPI
      .tutorialSessionStop?.(sessionId)
      .catch(() => undefined);
    if (!stopResult?.success) {
      set({ status: "saveFailed", error: "stop_failed" });
      return;
    }

    set({ status: "generating", clickFallback: stopResult.clickFallback ?? null });
    const generateResult = await window.electronAPI.tutorialSessionGenerate?.({
      record: stopResult.record,
      ...resolveTutorialSettings(),
    });
    if (!generateResult) {
      set({ status: "idle", sessionId: null, startedAt: null, error: "generation_failed" });
      return;
    }
    if (!generateResult.success) {
      logger.error(
        "Tutorial generation failed",
        { error: generateResult.error, message: generateResult.message },
        "tutorial"
      );
      set({
        status: "idle",
        sessionId: null,
        startedAt: null,
        error: generateResult.error ?? "generation_failed",
      });
      return;
    }
    set({ status: "idle", sessionId: null, startedAt: null });
  },

  // The tutorial hotkey always reaches the renderer (both start and stop run
  // through the pill's own paths): the mic lives here, the pill's status
  // machine only advances from this store's actions, and only this store
  // holds the session's generation settings — a stop owned by main would
  // stick the pill in "recording" and generate without the user's settings.
  handleToggleRequested: async () => {
    if (get().status === "idle") {
      await get().start();
      return;
    }
    if (get().status === "recording") {
      await get().stopAndGenerate();
    }
  },

  dismissNotices: () =>
    set({
      error: null,
      clickFallback: null,
      narrationIncomplete: false,
      screenshotsIncomplete: false,
    }),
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

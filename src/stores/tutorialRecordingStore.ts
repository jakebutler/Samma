import { create } from "zustand";
import {
  getSettings,
  selectIsCloudNoteFormattingMode,
  selectPolicyEffectiveSettings,
  selectResolvedNoteFormatting,
} from "./settingsStore";
import { usePolicyStore } from "./policyStore";
import logger from "../utils/logger";
import type { TutorialSessionRecord } from "../types/electron";

// Tutorial sessions (build spec Pillar 2). The renderer's job is narrow: run
// the pre-session screen-recording gate, capture the narration mic as 16 kHz
// PCM16 chunks and forward them to main (main owns the WAV, the session
// clock, the click tap, and generation), and own stop+generate — from the
// pill and from the tutorial hotkey alike, so the status machine and the
// generation settings always live in one place.

type TutorialStatus = "idle" | "starting" | "recording" | "stopping" | "generating";

interface TutorialRecordingState {
  status: TutorialStatus;
  sessionId: string | null;
  startedAt: number | null;
  // Why click capture is not available this session ("accessibility",
  // "unavailable") — the spec's say-so fallback, surfaced in the UI.
  clickFallback: string | null;
  captureCount: number;
  error: string | null;
  start: () => Promise<boolean>;
  capture: (source: "manual") => Promise<void>;
  stopAndGenerate: () => Promise<void>;
  handleToggleRequested: () => Promise<void>;
  dismissNotices: () => void;
}

// Same continuous-posting shape as the dictation worklet (pcm-streaming-
// processor): fixed-size Int16Array chunks posted as they fill. A 16 kHz
// AudioContext feeds it, so the chunk PCM is 16 kHz mono — exactly what the
// main-process WAV writer and whisper.cpp expect.
function getTutorialWorkletBlobUrl(): string {
  const code = `
const BUFFER_SIZE = 4800; // 300 ms of 16 kHz
class TutorialPcmProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._buffer = new Int16Array(BUFFER_SIZE);
    this._offset = 0;
  }
  process(inputs) {
    const input = inputs[0]?.[0];
    if (!input) return true;
    for (let i = 0; i < input.length; i++) {
      const s = Math.max(-1, Math.min(1, input[i]));
      this._buffer[this._offset++] = s < 0 ? s * 0x8000 : s * 0x7fff;
      if (this._offset >= BUFFER_SIZE) {
        this.port.postMessage(this._buffer.buffer, [this._buffer.buffer]);
        this._buffer = new Int16Array(BUFFER_SIZE);
        this._offset = 0;
      }
    }
    return true;
  }
}
registerProcessor("tutorial-pcm-processor", TutorialPcmProcessor);
`;
  return URL.createObjectURL(new Blob([code], { type: "application/javascript" }));
}

let workletUrl: string | null = null;
let micStream: MediaStream | null = null;
let audioContext: AudioContext | null = null;
let cleanupListenersBound = false;

function teardownMicCapture(): void {
  micStream?.getTracks().forEach((track) => track.stop());
  micStream = null;
  void audioContext?.close().catch(() => {});
  audioContext = null;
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
  error: null,

  start: async () => {
    if (get().status !== "idle") return false;
    set({ status: "starting", error: null });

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

    const startResult = await api.tutorialSessionStart?.();
    if (!startResult) {
      set({ status: "idle", error: "start_failed" });
      return false;
    }
    if (!startResult.success) {
      set({ status: "idle", error: startResult.reason });
      return false;
    }

    try {
      micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      audioContext = new AudioContext({ sampleRate: 16000 });
      workletUrl ??= getTutorialWorkletBlobUrl();
      await audioContext.audioWorklet.addModule(workletUrl);
      const node = new AudioWorkletNode(audioContext, "tutorial-pcm-processor", {
        channelCount: 1,
        channelCountMode: "explicit",
      });
      node.port.onmessage = (event) => {
        if (event.data instanceof ArrayBuffer) void api.tutorialSessionAudio?.(event.data);
      };
      audioContext.createMediaStreamSource(micStream).connect(node);

      if (!cleanupListenersBound) {
        cleanupListenersBound = true;
        api.onTutorialClickFallback?.((payload) => {
          useTutorialRecordingStore.setState({ clickFallback: payload.reason });
        });
      }

      set({
        status: "recording",
        sessionId: startResult.id,
        startedAt: startResult.startedAt,
        clickFallback: null,
        captureCount: 0,
      });
      return true;
    } catch (error) {
      logger.error("Tutorial mic capture failed", { error: (error as Error).message }, "tutorial");
      teardownMicCapture();
      await api.tutorialSessionStop?.();
      set({ status: "idle", error: "mic_unavailable" });
      return false;
    }
  },

  capture: async (source) => {
    if (get().status !== "recording") return;
    const result = await window.electronAPI.tutorialSessionCapture?.(source);
    if (result?.success) {
      set((state) => ({ captureCount: state.captureCount + 1 }));
    }
  },

  stopAndGenerate: async () => {
    if (get().status !== "recording") return;
    set({ status: "stopping" });
    teardownMicCapture();

    const stopResult = await window.electronAPI.tutorialSessionStop?.();
    if (!stopResult) {
      set({
        status: "idle",
        sessionId: null,
        startedAt: null,
        error: "stop_failed",
      });
      return;
    }
    if (!stopResult.success) {
      set({
        status: "idle",
        sessionId: null,
        startedAt: null,
        error: stopResult.error ?? "stop_failed",
      });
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

  dismissNotices: () => set({ error: null, clickFallback: null }),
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

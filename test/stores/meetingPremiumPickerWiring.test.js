const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createRendererServer,
  installBrowserGlobals,
  installMicCaptureGlobals,
} = require("../lib/rendererTestHarness");

// Phase 4b wiring: the picked premium provider reaches the start options main
// consumes at stop (PR 4a's plan is fixed from these options), the overlay's
// start-args choice outranks the note view's setting, a choice whose key was
// deleted never arms the engine, and the setting resets after each recording
// so premium stays opt-in per meeting, never a default.

const NOTE_ID = 41;

function createElectronAPI() {
  const noopListener = () => () => {};
  const calls = { starts: [], stops: [] };
  const api = {
    checkSystemAudioAccess: async () => ({
      granted: true,
      status: "granted",
      mode: "native",
      strategy: "native",
    }),
    meetingTranscriptionStart: async (options) => {
      calls.starts.push(options);
      return { success: true, systemAudioMode: "native", systemAudioStrategy: "native" };
    },
    meetingTranscriptionSetSystemAudioAvailable: async () => ({ success: true }),
    meetingTranscriptionStop: async (sessionId, reason) => {
      calls.stops.push({ sessionId, reason });
      return { success: true, transcript: "" };
    },
    meetingTranscriptionSend: () => {},
    getNote: async (id) => (id === NOTE_ID ? note : null),
    updateNote: async () => ({ success: true }),
    onMeetingTranscriptionSegment: noopListener,
    onNoteDeleted: noopListener,
    onNoteSynced: noopListener,
    onMeetingSpeakerIdentified: noopListener,
    onMeetingSpeakersMerged: noopListener,
    onMeetingSessionSpeakerConfigUpdated: noopListener,
    onMeetingTranscriptionError: noopListener,
    onMeetingTranscriptionFatalError: noopListener,
    onMeetingSystemAudioSilent: noopListener,
    onMeetingDiarizationComplete: noopListener,
  };
  return { api, calls };
}

const note = {
  id: NOTE_ID,
  title: "Discovery call",
  folder_id: null,
  transcript: null,
  diarization_enabled: null,
  expected_speaker_count: null,
};

async function load(t, api) {
  installMicCaptureGlobals(t);
  installBrowserGlobals(t, {
    window: {
      electronAPI: api,
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      addEventListener: () => {},
      removeEventListener: () => {},
    },
  });
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-meeting-premium-picker-wiring-",
  });
  const store = await vite.ssrLoadModule("/stores/meetingRecordingStore.ts");
  const { startRecordingForNote } = await vite.ssrLoadModule("/hooks/useCreateNote.ts");
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  return { store, startRecordingForNote, useSettingsStore };
}

test("the note view's choice persists into the start options main consumes", async (t) => {
  const { api, calls } = createElectronAPI();
  const { store, startRecordingForNote, useSettingsStore } = await load(t, api);
  useSettingsStore.setState({
    assemblyaiApiKey: "key-a",
    elevenlabsApiKey: "key-e",
    meetingPremiumProvider: "scribe",
  });

  assert.equal(await startRecordingForNote(note, undefined, "record-button"), true);
  await store.stopRecording();

  assert.equal(calls.starts[0].meetingPremiumProvider, "scribe");
  // Opt-in per meeting: the choice does not survive the recording it armed.
  assert.equal(useSettingsStore.getState().meetingPremiumProvider, "off");
});

test("the overlay's start-args choice wins over the setting", async (t) => {
  const { api, calls } = createElectronAPI();
  const { store, startRecordingForNote, useSettingsStore } = await load(t, api);
  useSettingsStore.setState({
    assemblyaiApiKey: "key-a",
    elevenlabsApiKey: "key-e",
    meetingPremiumProvider: "off",
  });

  assert.equal(
    await startRecordingForNote(note, undefined, "prompt", undefined, undefined, "assemblyai"),
    true
  );
  await store.stopRecording();

  assert.equal(calls.starts[0].meetingPremiumProvider, "assemblyai");
  // An args choice never touched the setting, so nothing to reset.
  assert.equal(useSettingsStore.getState().meetingPremiumProvider, "off");
});

test("a choice whose key is missing snaps to off and never arms the engine", async (t) => {
  const { api, calls } = createElectronAPI();
  const { store, startRecordingForNote, useSettingsStore } = await load(t, api);
  // Scribe chosen, but only the AssemblyAI key is saved.
  useSettingsStore.setState({
    assemblyaiApiKey: "key-a",
    elevenlabsApiKey: "",
    meetingPremiumProvider: "scribe",
  });

  assert.equal(await startRecordingForNote(note, undefined, "record-button"), true);
  await store.stopRecording();

  assert.equal(calls.starts[0].meetingPremiumProvider, "off");
});

test("an args override is snapped the same way — no key, no premium", async (t) => {
  const { api, calls } = createElectronAPI();
  const { store, startRecordingForNote, useSettingsStore } = await load(t, api);
  useSettingsStore.setState({
    assemblyaiApiKey: "",
    elevenlabsApiKey: "",
    meetingPremiumProvider: "off",
  });

  assert.equal(
    await startRecordingForNote(note, undefined, "prompt", undefined, undefined, "assemblyai"),
    true
  );
  await store.stopRecording();

  assert.equal(calls.starts[0].meetingPremiumProvider, "off");
});

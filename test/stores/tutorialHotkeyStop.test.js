const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
  createRendererServer,
  installBrowserGlobals,
  installMicCaptureGlobals,
} = require("../lib/rendererTestHarness");

// Review finding (art_gQcNJmpS, High): the tutorial hotkey's stop ran entirely
// in main, so the pill stuck in "recording" and generation lost the renderer's
// settings. The toggle now always reaches the renderer, whose store owns
// stop+generate exactly as it does from the pill.

function createElectronAPI() {
  const calls = { starts: 0, stops: 0, generates: [] };
  const noopListener = () => () => {};
  const api = {
    checkScreenRecordingAccess: async () => ({ granted: true, needsRelaunch: false }),
    requestScreenRecordingAccess: async () => ({ granted: true, needsRelaunch: false }),
    tutorialSessionStart: async () => {
      calls.starts += 1;
      return { success: true, id: "session-1", startedAt: 1234 };
    },
    tutorialSessionStop: async () => {
      calls.stops += 1;
      return { success: true, record: { id: "record-1" }, clickFallback: null };
    },
    tutorialSessionGenerate: async (request) => {
      calls.generates.push(request);
      return { success: true };
    },
    tutorialSessionCapture: async () => ({ success: true }),
    onTutorialToggleRequested: noopListener,
    onTutorialClickFallback: noopListener,
  };
  return { api, calls };
}

async function loadStore(t, electronAPI) {
  installMicCaptureGlobals(t);
  installBrowserGlobals(t, {
    window: {
      electronAPI,
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      addEventListener: () => {},
      removeEventListener: () => {},
    },
  });
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-tutorial-hotkey-stop-test-",
  });
  const store = await vite.ssrLoadModule("/stores/tutorialRecordingStore.ts");
  const settings = await vite.ssrLoadModule("/stores/settingsStore.ts");
  return { store, settings };
}

async function startRecording(t) {
  const { api, calls } = createElectronAPI();
  const { store, settings } = await loadStore(t, api);
  // The user's generation settings, as the settings UI would have left them.
  settings.useSettingsStore.setState({
    noteFormattingMode: "local",
    noteFormattingModel: "test-local-llm",
    preferredLanguage: "de",
    whisperModel: "base.en",
  });
  const started = await store.useTutorialRecordingStore.getState().start();
  assert.equal(started, true, "session started");
  assert.equal(store.useTutorialRecordingStore.getState().status, "recording");
  return { store, calls };
}

test("a hotkey toggle during recording stops and generates through the store's own paths", async (t) => {
  const { store, calls } = await startRecording(t);

  await store.useTutorialRecordingStore.getState().handleToggleRequested();

  assert.equal(calls.stops, 1, "main stopped the session exactly once");
  assert.equal(calls.generates.length, 1, "generation ran once");
  // The generated tutorial receives the renderer's settings — the same
  // resolveTutorialSettings() payload the pill's stop button sends.
  assert.deepEqual(calls.generates[0], {
    record: { id: "record-1" },
    modelId: "test-local-llm",
    language: "de",
    whisperModel: "base.en",
  });
  // The status machine ran through the store's own transitions: the pill is
  // idle again, never stuck on "recording".
  assert.equal(store.useTutorialRecordingStore.getState().status, "idle");
  assert.equal(store.useTutorialRecordingStore.getState().sessionId, null);
});

test("a hotkey toggle from idle starts a session, and one mid-stop is a no-op", async (t) => {
  const { api, calls } = createElectronAPI();
  const { store } = await loadStore(t, api);

  await store.useTutorialRecordingStore.getState().handleToggleRequested();
  assert.equal(calls.starts, 1, "idle toggle starts");
  assert.equal(calls.stops, 0);
  assert.equal(store.useTutorialRecordingStore.getState().status, "recording");

  // "starting"/"stopping"/"generating" are neither idle nor recording: a
  // second press in flight must not double-stop or restart.
  store.useTutorialRecordingStore.setState({ status: "stopping" });
  await store.useTutorialRecordingStore.getState().handleToggleRequested();
  assert.equal(calls.stops, 0, "in-flight toggle does not stop again");
  assert.equal(calls.starts, 1, "in-flight toggle does not start again");
});

// The main-side half of the fix, pinned at source level: the Alt+Command+T
// slot must broadcast the toggle to the renderer and must not stop or
// generate in main (the same call-site pin style as
// meetingPremiumRegenerationWiring.test.js).
test("the tutorial hotkey slot broadcasts the toggle and never stops in main", () => {
  const source = fs.readFileSync(path.join(__dirname, "../../src/helpers/ipcHandlers.js"), "utf8");
  const slotAt = source.indexOf('hotkeyManager.registerSlot("tutorial", "Alt+Command+T"');
  assert.ok(slotAt > 0, "the tutorial toggle slot is registered");
  const slotBody = source.slice(slotAt, source.indexOf("});", slotAt));
  assert.match(
    slotBody,
    /broadcastToWindows\("tutorial-toggle-requested"/,
    "the slot hands the toggle to the renderer"
  );
  assert.doesNotMatch(
    slotBody,
    /_stopTutorialSession|_generateTutorial/,
    "the slot never stops or generates in main"
  );
});

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const React = require("react");
const { createRendererServer } = require("../lib/rendererTestHarness");
const { ENGLISH_I18N_MOCK, installHappyDom, interactions } = require("../lib/happyDomDialog");
const { managedPolicy } = require("../helpers/harness/policyFixtures");
const { ready, writerFailed, exportPending } = require("../fixtures/tutorialDrafts");

let browser, createRoot, vite, store, policy, Section, View, Pill, recorder, settings, meetings;
let root, host, summaries, callbacks, calls, run, discard, list;
const opened = [];
const settingsOpened = [];

const NOTE_STORE = `
 export const openNote = (note) => window.__opened.push(note);
 export const useNotes = () => [];
 export const useSpaces = () => [];
 export const getSpacesValue = () => [];
 export const useFolders = () => [];
 export const useActiveNote = () => null;
 export const useActiveNoteId = () => null;
 export const useActiveFolderId = () => null;
 export const useActiveContext = () => null;
 export const useIsTreeLoading = () => false;
 export const initializeNotes = () => {};
 export const initializeNotesTree = () => {};
 export const loadFolders = () => {};
 export const setActiveNoteId = () => {};
 export const setActiveContext = () => {};
 export const revealContainer = () => {};
 export const createFolder = () => {};
 export const getNoteFromStore = () => null;
 export const markNoteEdited = () => {};
 export const wasNoteDeletedHere = () => false;
`;

test.before(async (t) => {
  ({ happyWindow: browser, createRoot } = await installHappyDom());
  Object.defineProperty(globalThis, "localStorage", {
    value: browser.localStorage,
    configurable: true,
  });
  browser.__opened = opened;
  vite = await createRendererServer(t, {
    resolveAlias: { "@": path.resolve(__dirname, "../../src") },
    mockModules: {
      "react-i18next": ENGLISH_I18N_MOCK,
      "/stores/noteStore": NOTE_STORE,
      "/utils/windowContext": "export const isControlPanelWindow = () => true;",
      "/hooks/useAuth":
        "export const useAuth = () => ({ isLoaded: true, isSignedIn: false, user: null });",
      "/ui/useToast":
        "const toast = () => {}; export const useToast = () => ({ toast, dismiss() {} });",
      "./NoteEditor": "export default () => null;",
      "./SpacesTree": "export default () => 'Private notes';",
      "./NotesStructureIntroDialog": "export default () => null;",
      "./ActionManagerDialog": "export default () => null;",
      "./AddNotesToFolderDialog": "export default () => null;",
      "./NotesOnboarding": "export default () => 'Notes onboarding';",
      "/hooks/useNotesOnboarding":
        "export const useNotesOnboarding = () => ({ isComplete: window.__onboarded, complete() {} });",
      "/hooks/useActionProcessing":
        "export const useActionProcessing = () => ({ state: 'idle', runAction() {} });",
      "/hooks/useTeamSpacesCapability": "export const useTeamSpacesCapability = () => false;",
    },
  });
  ({ useTutorialDraftStore: store } = await vite.ssrLoadModule("/stores/tutorialDraftStore.ts"));
  ({ usePolicyStore: policy } = await vite.ssrLoadModule("/stores/policyStore.ts"));
  ({ useSettingsStore: settings } = await vite.ssrLoadModule("/stores/settingsStore.ts"));
  const { default: DraftsSection } = await vite.ssrLoadModule(
    "/components/notes/TutorialDraftsSection.tsx"
  );
  const { observeTutorialDrafts } = await vite.ssrLoadModule("/stores/tutorialDraftStore.ts");
  Section = function ObservedSection(props) {
    React.useEffect(observeTutorialDrafts, []);
    return React.createElement(DraftsSection, props);
  };
  ({ useMeetingRecordingStore: meetings } = await vite.ssrLoadModule(
    "/stores/meetingRecordingStore.ts"
  ));
  ({ default: View } = await vite.ssrLoadModule("/components/notes/PersonalNotesView.tsx"));
  ({ default: Pill } = await vite.ssrLoadModule("/components/notes/TutorialRecordingPill.tsx"));
  ({ useTutorialRecordingStore: recorder } = await vite.ssrLoadModule(
    "/stores/tutorialRecordingStore.ts"
  ));
});
test.after(async () => browser?.happyDOM.close());
test.beforeEach(() => {
  summaries = [structuredClone(ready), structuredClone(writerFailed)];
  callbacks = {};
  calls = [];
  opened.length = 0;
  settingsOpened.length = 0;
  browser.__onboarded = true;
  meetings.setState({ isRecording: false, windowWidth: 1200 });
  policy.setState({ status: "unmanaged", policy: null, appVersion: "1.12.3" });
  run = async () => ({ success: false, code: "writing_failed" });
  discard = async () => ({ success: true });
  list = async () => ({ success: true, drafts: structuredClone(summaries) });
  browser.electronAPI = {
    tutorialDraftList: () => list(),
    onTutorialDraftsChanged: (fn) => {
      callbacks.changed = fn;
      return () => delete callbacks.changed;
    },
    onDatabaseAccountScopeChanged: (fn) => {
      callbacks.scope = fn;
      return () => delete callbacks.scope;
    },
    onAuthTokenStateChanged: (fn) => {
      callbacks.auth = fn;
      return () => delete callbacks.auth;
    },
    tutorialDraftRun: (request) => {
      calls.push(["run", request]);
      return run(request);
    },
    tutorialDraftDiscard: (request) => {
      calls.push(["discard", request]);
      return discard(request);
    },
    getNote: async (id) => ({ id, title: "Tutorial", space_id: 4, folder_id: 9 }),
    listWhisperModels: async () => ({
      success: true,
      models: ["base", "small"].map((model) => ({ model, downloaded: true, success: true })),
    }),
    modelGetAll: async () => [
      { id: "writer-a", name: "Writer A", isDownloaded: true },
      { id: "not-installed", name: "Not installed", isDownloaded: false },
      { id: "downloading", name: "Downloading", isDownloaded: true, isDownloading: true },
    ],
    openSettingsSection: async (section) => settingsOpened.push(section),
    tutorialSessionStatus: async () => ({ success: true, state: "idle" }),
  };
  host = browser.document.createElement("div");
  browser.document.body.append(host);
  root = createRoot(host);
});
test.afterEach(async () => {
  await React.act(async () => root.unmount());
  host.remove();
});
const ui = () => interactions(browser);
const mount = (Component = Section, props = {}) =>
  React.act(async () => root.render(React.createElement(Component, props)));
const rows = () => [...host.querySelectorAll("li")];
const button = (name, within = browser.document) =>
  [...within.querySelectorAll("button")].find((node) => node.textContent.trim() === name);
const click = async (name, within) => {
  const node = button(name, within);
  assert.ok(node, `button ${name} exists`);
  await ui().focus(node);
  await ui().click(node);
  await ui().settle();
  return node;
};
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

test("Notes product entry shows independent drafts above Private with zero completed notes, also before onboarding", async () => {
  summaries[1].screenshotsIncomplete = true;
  await mount(View);
  assert.equal(rows().length, 2);
  assert.ok(
    host.textContent.indexOf("Tutorial drafts") < host.textContent.indexOf("Private notes")
  );
  assert.ok(rows()[0].querySelector("time").dateTime.includes("2026-12-08"));
  assert.match(rows()[0].textContent, /1 min.*5 sec.*1.5 kB/);
  assert.match(rows()[1].textContent, /writing model is unavailable/);
  assert.match(rows()[1].textContent, /screenshot could not be captured/);
  assert.doesNotMatch(rows()[0].textContent, /screenshot could not be captured/);
  browser.__onboarded = false;
  await mount(View);
  assert.equal(rows().length, 2);
  assert.match(host.textContent, /Notes onboarding/);
});

test("Retry disables duplicates, keeps the row and keyboard focus after failure; invalidation and restart refetch", async () => {
  const result = deferred();
  run = () => result.promise;
  await mount();
  const retry = await click("Retry", rows()[0]);
  assert.equal(retry.disabled, true);
  assert.ok([...rows()[0].querySelectorAll("button")].every((node) => node.disabled));
  await ui().click(retry);
  assert.equal(calls.length, 1);
  await ui().act(() => result.resolve({ success: false, code: "transcription_failed" }));
  await ui().settle();
  assert.equal(rows().length, 2);
  assert.equal(browser.document.activeElement, retry);
  assert.match(rows()[0].textContent, /Narration could not be transcribed/);
  assert.deepEqual(calls[0], ["run", { draftId: ready.id, mode: "retry" }]);
  summaries = [{ ...writerFailed, busy: true, actions: [] }];
  await ui().act(() => callbacks.changed());
  assert.equal(rows().length, 1);
  assert.equal(rows()[0].querySelectorAll("button").length, 0);
  await ui().act(() => root.render(null));
  await mount();
  assert.equal(rows().length, 1);
});

test("Save basic opens the saved note even when completion invalidation removes its row before IPC returns", async () => {
  const result = deferred();
  run = () => result.promise;
  await mount();
  await click("Save basic tutorial", rows()[1]);
  summaries = [ready];
  await ui().act(() => callbacks.changed());
  assert.equal(rows().length, 1);
  await ui().act(() => result.resolve({ success: true, noteId: 77, resultKind: "basic" }));
  assert.deepEqual(calls[0], ["run", { draftId: writerFailed.id, mode: "basic" }]);
  assert.deepEqual(
    opened.map(({ id }) => id),
    [77]
  );
});

test("pending export offers Open note and discard confirms that the saved note is kept; cancel and failure retain the row", async () => {
  summaries = [exportPending];
  await mount();
  assert.match(host.textContent, /Note saved. Export pending/);
  assert.match(host.textContent, /Markdown export could not finish/);
  await click("Open note", rows()[0]);
  assert.equal(opened[0].id, 77);
  await click("Discard recording", rows()[0]);
  assert.match(browser.document.body.textContent, /Your saved note is kept/);
  assert.equal(browser.document.activeElement, button("Keep recording"));
  await click("Keep recording");
  assert.equal(calls.length, 0);
  discard = async () => ({ success: false, code: "discard_failed" });
  const opener = await click("Discard recording", rows()[0]);
  await click("Discard recording", browser.document.querySelector('[role="dialog"]'));
  assert.equal(rows().length, 1);
  assert.match(host.textContent, /Recording could not be discarded/);
  assert.equal(browser.document.activeElement, opener);
  const result = deferred();
  discard = () => result.promise;
  await click("Discard recording", rows()[0]);
  await click("Discard recording", browser.document.querySelector('[role="dialog"]'));
  assert.equal(rows().length, 1, "no optimistic deletion");
  summaries = [];
  await ui().act(() => result.resolve({ success: true }));
  assert.equal(rows().length, 0);
  assert.equal(host.querySelector("section"), null);
  assert.deepEqual(calls[0], ["discard", { draftId: ready.id }]);
});

test("transcription picker offers installed policy-allowed Whisper only, Escape cancels, confirmed override is draft scoped", async () => {
  summaries = [
    {
      ...ready,
      failure: { stage: "transcribe", code: "transcription_model_missing" },
      actions: ["retry", "chooseTranscriber", "discard"],
    },
  ];
  policy.setState({
    status: "managed",
    policy: managedPolicy({
      transcription: { allowedModes: ["local"], allowedLocalModels: ["small"] },
    }),
  });
  const before = settings.getState().whisperModel;
  await mount();
  const opener = await click("Choose model and retry", rows()[0]);
  assert.deepEqual(
    [...browser.document.querySelectorAll("option")].map((node) => node.value),
    ["small"]
  );
  await ui().press(browser.document.activeElement, "Escape");
  await ui().settle();
  assert.equal(calls.length, 0);
  assert.equal(browser.document.activeElement, opener);
  await click("Choose model and retry", rows()[0]);
  await click("Choose model and retry", browser.document.querySelector('[role="dialog"]'));
  assert.deepEqual(calls[0], [
    "run",
    { draftId: ready.id, mode: "retry", override: { stage: "transcribe", modelId: "small" } },
  ]);
  assert.equal(settings.getState().whisperModel, before);
});

test("writer picker filters downloads, Cancel starts nothing; empty/denied models link to Settings without starting", async () => {
  summaries = [writerFailed];
  await mount();
  await click("Choose model and retry", rows()[0]);
  assert.deepEqual(
    [...browser.document.querySelectorAll("option")].map((node) => node.value),
    ["writer-a"]
  );
  await click("Cancel");
  assert.equal(calls.length, 0);
  await click("Choose model and retry", rows()[0]);
  await ui().act(() =>
    policy.setState({ status: "managed", policy: managedPolicy({ llm: { allowedModes: [] } }) })
  );
  await ui().settle();
  assert.match(browser.document.body.textContent, /No installed models are available/);
  assert.equal(
    button("Choose model and retry", browser.document.querySelector('[role="dialog"]')).disabled,
    true
  );
  await click("Open model settings");
  assert.deepEqual(settingsOpened, ["llms"]);
  assert.equal(calls.length, 0);
});

test("scope switch clears old rows and dialogs synchronously, rejects late list and run results, local drafts return after a scope refresh", async () => {
  const result = deferred();
  const listing = deferred();
  run = () => result.promise;
  await mount();
  await click("Retry", rows()[0]);
  list = () => listing.promise;
  await ui().act(() => callbacks.changed());
  summaries = [];
  list = async () => ({ success: true, drafts: [] });
  await ui().act(() => callbacks.scope());
  assert.equal(rows().length, 0);
  await ui().act(() => listing.resolve({ success: true, drafts: [ready] }));
  await ui().act(() => result.resolve({ success: true, noteId: 88, resultKind: "rewritten" }));
  assert.equal(rows().length, 0);
  assert.deepEqual(opened, []);
  summaries = [ready];
  list = async () => ({ success: true, drafts: summaries });
  await ui().act(() => callbacks.scope());
  assert.equal(rows().length, 1);
  summaries = [writerFailed];
  await ui().act(() => callbacks.changed());
  await click("Choose model and retry", rows()[0]);
  summaries = [];
  await ui().act(() => callbacks.scope());
  assert.equal(browser.document.querySelector('[role="dialog"]'), null);
});

test("list failure is an explicit load error with Retry; missing originals, deleted notes, no speech and disk errors are specific", async () => {
  list = async () => ({ success: false, code: "note_save_failed" });
  await mount();
  assert.match(host.textContent, /Tutorial drafts could not be loaded/);
  list = async () => ({ success: true, drafts: summaries });
  await click("Retry");
  for (const [code, text] of [
    ["input_missing", /Original narration or screenshots are missing/],
    ["note_deleted", /The tutorial note was deleted/],
    ["no_speech", /No speech was transcribed/],
    ["note_save_failed", /Check available disk space/],
  ]) {
    summaries = [{ ...ready, failure: { stage: "save", code } }];
    await ui().act(() => callbacks.changed());
    assert.match(rows()[0].textContent, text);
    if (code === "input_missing" || code === "note_deleted")
      assert.deepEqual(
        [...rows()[0].querySelectorAll("button")].map((node) => node.textContent),
        ["Discard recording"]
      );
  }
});

test("recording pill View draft navigates and focuses its recovery row; dismissal only clears the notice and independent warnings survive", async () => {
  recorder.setState({
    status: "idle",
    savedDraftId: ready.id,
    narrationIncomplete: true,
    screenshotsIncomplete: true,
    error: null,
  });
  let navigated = false;
  await mount(Pill, {
    onViewDraft: () => {
      navigated = true;
    },
  });
  assert.match(browser.document.body.textContent, /Some narration could not be captured/);
  assert.match(browser.document.body.textContent, /A screenshot could not be captured/);
  await click("View draft");
  assert.equal(navigated, true);
  assert.equal(store.getState().requestedDraftId, ready.id);
  assert.equal(recorder.getState().narrationIncomplete, true);
  assert.equal(recorder.getState().screenshotsIncomplete, true);
  await ui().click(browser.document.querySelector('[aria-label="Dismiss"]'));
  assert.equal(recorder.getState().savedDraftId, null);
  assert.equal(calls.length, 0);
  // Keep the shortcut request while mounting the actual Notes recovery surface.
  await mount(View);
  assert.equal(browser.document.activeElement, rows()[0]);
});

test("the pill tracks writing, offers View draft on failure and disappears after publication", async () => {
  summaries = [{ ...writerFailed, busy: true, failure: null, actions: [] }];
  recorder.setState({
    status: "idle",
    savedDraftId: writerFailed.id,
    narrationIncomplete: false,
    screenshotsIncomplete: false,
    error: null,
  });
  await mount(Pill);
  assert.match(browser.document.body.textContent, /Writing tutorial/);
  assert.equal(button("View draft"), undefined);
  summaries = [writerFailed];
  await ui().act(() => callbacks.changed());
  assert.match(browser.document.body.textContent, /writing model is unavailable/);
  assert.ok(button("View draft"));
  summaries = [];
  await ui().act(() => callbacks.changed());
  assert.equal(button("View draft"), undefined);
  assert.equal(browser.document.querySelector('[aria-label="Dismiss"]'), null);
});

test("the pill displays a missed screenshot before and after publication until its owner dismisses it", async () => {
  summaries = [{ ...writerFailed, screenshotsIncomplete: true }];
  recorder.setState({
    status: "idle",
    savedDraftId: writerFailed.id,
    narrationIncomplete: false,
    screenshotsIncomplete: false,
    captureWarningId: null,
    error: null,
  });
  await mount(Pill);
  assert.match(browser.document.body.textContent, /A screenshot could not be captured/);
  let warned = true;
  browser.electronAPI.tutorialSessionStatus = async () => ({
    success: true,
    state: "idle",
    captureWarningId: warned ? writerFailed.id : undefined,
  });
  browser.electronAPI.tutorialDismissCaptureWarning = async ({ draftId }) => {
    assert.equal(draftId, writerFailed.id);
    warned = false;
    return { success: true };
  };
  summaries = [];
  await ui().act(() => {
    recorder.setState({ captureWarningId: writerFailed.id });
    callbacks.changed();
  });
  assert.equal(button("View draft"), undefined);
  assert.match(browser.document.body.textContent, /A screenshot could not be captured/);
  await ui().click(browser.document.querySelector('[aria-label="Dismiss"]'));
  await ui().settle();
  assert.equal(warned, false);
  assert.doesNotMatch(browser.document.body.textContent, /A screenshot could not be captured/);
});

test("writer override confirms only this draft and a Settings round trip needs an explicit retry", async () => {
  summaries = [writerFailed];
  const original = settings.getState().localLlmModel;
  await mount();
  await click("Choose model and retry", rows()[0]);
  await click("Choose model and retry", browser.document.querySelector('[role="dialog"]'));
  assert.deepEqual(calls[0], [
    "run",
    { draftId: writerFailed.id, mode: "retry", override: { stage: "write", modelId: "writer-a" } },
  ]);
  assert.equal(settings.getState().localLlmModel, original);
  browser.electronAPI.modelGetAll = async () => [];
  await click("Choose model and retry", rows()[0]);
  await click("Open model settings");
  assert.equal(calls.length, 1);
  await ui().act(() => root.render(null));
  browser.electronAPI.modelGetAll = async () => [
    { id: "writer-new", name: "New writer", isDownloaded: true },
  ];
  await mount();
  assert.equal(calls.length, 1, "returning to Notes never auto starts");
  await click("Retry", rows()[0]);
  assert.deepEqual(calls[1], ["run", { draftId: writerFailed.id, mode: "retry" }]);
});

test("saveFailed pill Retry save seals the session; abandon Keep vs Discard hit session IPC", async () => {
  const sessionId = "pill-save-failed-session";
  const stops = [];
  const abandons = [];
  let sealed = false;
  browser.electronAPI.tutorialSessionStop = async (id, settings) => {
    stops.push({ id, settings });
    sealed = true;
    return { success: true, draftId: sessionId };
  };
  browser.electronAPI.tutorialSessionAbandon = async (request) => {
    abandons.push(request);
    return { success: true };
  };
  browser.electronAPI.tutorialCaptureEnd = async () => ({ success: true });
  browser.electronAPI.onTutorialFlushRequested = () => () => {};
  browser.electronAPI.getDatabaseAccountScope = async () => ({ accountId: null });
  browser.electronAPI.tutorialSessionStatus = async () => ({
    success: true,
    state: sealed ? "idle" : "saveFailed",
    sessionId: sealed ? undefined : sessionId,
    startedAt: 100,
    canRetrySave: !sealed,
    ownsCapture: false,
  });
  recorder.setState({
    status: "saveFailed",
    sessionId,
    startedAt: 100,
    ownsCapture: false,
    captureCount: 0,
    error: "stop_failed",
    clickFallback: null,
    savedDraftId: null,
    narrationIncomplete: false,
    screenshotsIncomplete: false,
    captureWarningId: null,
  });
  await mount(Pill);
  assert.match(browser.document.body.textContent, /Recording could not be saved/);
  await click("Retry save");
  await ui().settle();
  assert.equal(stops.length, 1);
  assert.equal(stops[0].id, sessionId);
  assert.equal(recorder.getState().status, "idle");

  recorder.setState({
    status: "saveFailed",
    sessionId,
    startedAt: 100,
    ownsCapture: false,
    captureCount: 0,
    error: "stop_failed",
    clickFallback: null,
    savedDraftId: null,
    narrationIncomplete: false,
    screenshotsIncomplete: false,
    captureWarningId: null,
  });
  await mount(Pill);
  await ui().settle();
  await click("Discard recording");
  assert.match(browser.document.body.textContent, /Discard the unsaved recording/);
  await click("Keep recording", browser.document.querySelector('[role="dialog"]'));
  assert.equal(abandons.length, 0);
  await click("Discard recording");
  await click("Discard recording", browser.document.querySelector('[role="dialog"]'));
  await ui().settle();
  assert.deepEqual(abandons, [{ sessionId }]);
  assert.equal(recorder.getState().status, "idle");
});

test("Notes layout changes keep drafts reachable and do not invalidate a user initiated save", async () => {
  const result = deferred();
  run = () => result.promise;
  await mount(View);
  await click("Save basic tutorial", rows()[1]);
  const scopeVersion = store.getState().scopeVersion;
  await ui().act(() => meetings.setState({ isRecording: true, windowWidth: 400 }));
  assert.equal(store.getState().scopeVersion, scopeVersion);
  assert.equal(host.querySelectorAll('section[aria-label="Tutorial drafts"]').length, 1);
  assert.equal(rows().length, 2);
  assert.ok([...rows()[1].querySelectorAll("button")].every((node) => node.disabled));
  await ui().act(() => result.resolve({ success: true, noteId: 101, resultKind: "basic" }));
  assert.equal(opened[0].id, 101);
});

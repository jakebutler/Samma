const assert = require("node:assert/strict");
const test = require("node:test");
const React = require("react");
const { createRendererServer } = require("../lib/rendererTestHarness");
const { ENGLISH_I18N_MOCK, installHappyDom, interactions } = require("../lib/happyDomDialog");

const ENGLISH_I18N = `${ENGLISH_I18N_MOCK}
  export const initReactI18next = { type: "3rdParty", init() {} };
`;

const PACKAGE_REF = "tutorial-13a7a301-78d7-437a-ae06-fe9ffd6f7d78-assets/shot-0001.png";

const TUTORIAL_NOTE = {
  id: 42,
  client_note_id: "tutorial-note",
  cloud_id: null,
  title: "Click workflow",
  note_type: "tutorial",
  content: `Intro\n\n![Step one](${PACKAGE_REF})`,
  enhanced_content: null,
  transcript: "",
  created_at: "2026-12-01T00:00:00.000Z",
  updated_at: "2026-12-01T00:00:00.000Z",
  space_id: null,
  folder_id: null,
  participants: "[]",
};

/** Shared NoteEditor isolation mocks. Omit `/ui/RichTextEditor` to exercise production wiring. */
function noteEditorMockModules(options = {}) {
  return {
    "react-i18next": ENGLISH_I18N,
    ...(options.mockRichTextEditor
      ? {
          "/ui/RichTextEditor": `
            export function RichTextEditor() { return null; }
          `,
        }
      : {}),
    "./MeetingTranscriptChat": `
      export function MeetingTranscriptChat() { return null; }
      export function SelectionBar() { return null; }
    `,
    "/EmbeddedChat": "export default function EmbeddedChat() { return null; }",
    "/useAuth": `
      export function useAuth() {
        return globalThis.__noteEditorAuth ?? { isSignedIn: false, user: null };
      }
    `,
    "/hooks/useEmbeddedChat": `
      export function useEmbeddedChat() {
        return {
          messages: [],
          switchConversation() {},
          agentState: "idle",
          sendMessage() {},
          sendInNewChat() {},
          send() {},
          reset() {},
          isStreaming: false,
          containerRef: { current: null },
        };
      }
    `,
    "/services/NoteSharingService": `
      export const NoteSharingService = {
        fetchAcl: async () => null,
        getShareSettings: (cloudId) =>
          globalThis.__noteEditorShareSettings?.[cloudId]
            ? Promise.resolve(globalThis.__noteEditorShareSettings[cloudId])
            : Promise.resolve(null),
      };
    `,
    "/hooks/useSpaceRoster": `
      export async function fetchSpaceRoster() { return []; }
      export function useSpaceRoster() { return null; }
    `,
    "/ui/useToast":
      "const toast = () => {}; export const useToast = () => ({ toast, dismiss() {} });",
    "./NoteBottomBar": "export default function NoteBottomBar() { return null; }",
    "./NoteBacklinks": "export function NoteBacklinks() { return null; }",
  };
}

function noteEditorProps(overrides = {}) {
  return {
    note: TUTORIAL_NOTE,
    onTitleChange() {},
    onContentChange() {},
    isSaving: false,
    isRecording: false,
    isProcessing: false,
    onStartRecording() {},
    onStopRecording() {},
    enhancement: null,
    ...overrides,
  };
}

async function loadMountedTutorialNoteEditor(t, options = {}) {
  const { happyWindow, createRoot } = await installHappyDom();
  const reveals = [];
  const queries = [];
  const imageReads = [];
  const canReveal = options.canReveal ?? true;
  happyWindow.electronAPI = {
    getOpenAIKey: async () => "",
    getSpeakerProfiles: async () => [],
    getSpeakerMappings: async () => [],
    getActions: async () => [],
    getNoteBacklinks: async () => [],
    listCalendarEvents: async () => [],
    tutorialCanRevealExport: async (request) => {
      queries.push(request);
      return { success: true, canReveal };
    },
    tutorialRevealExport: async (request) => {
      reveals.push(request);
      return options.revealResult ?? { success: true };
    },
    tutorialReadImage: async (request) => {
      imageReads.push(request);
      return { success: true, bytes: Uint8Array.of(1, 2, 3) };
    },
    onDatabaseAccountScopeChanged: () => () => {},
    onTutorialDraftsChanged: () => () => {},
    ...options.electronAPI,
  };
  const vite = await createRendererServer(t, {
    cachePrefix: "samma-note-editor-tutorial-dom-",
    noExternal: ["react-i18next"],
    resolveAlias: options.resolveAlias,
    mockModules: { ...noteEditorMockModules(options), ...options.mockModules },
  });
  const NoteEditor = (await vite.ssrLoadModule("/components/notes/NoteEditor.tsx")).default;
  const host = happyWindow.document.createElement("div");
  happyWindow.document.body.append(host);
  const root = createRoot(host);
  const ui = interactions(happyWindow);
  const render = (overrides) =>
    React.act(async () => {
      root.render(React.createElement(NoteEditor, noteEditorProps(overrides)));
      await new Promise((done) => setImmediate(done));
    });
  const unmount = () => React.act(async () => root.unmount());
  return { render, unmount, reveals, queries, imageReads, host, ui, vite, happyWindow };
}

test("tutorial note offers Show tutorial files when export exists and reveal uses the note id", async (t) => {
  const ui = await loadMountedTutorialNoteEditor(t, { mockRichTextEditor: true });
  t.after(() => ui.unmount());
  await ui.render({});
  await React.act(async () => {
    await new Promise((done) => setImmediate(done));
    await new Promise((done) => setImmediate(done));
  });
  const button = [...ui.host.querySelectorAll("button")].find((node) =>
    node.textContent.includes("Show tutorial files")
  );
  assert.ok(ui.queries.length > 0, "tutorial export availability was queried");
  assert.ok(button, "reveal control is rendered");
  await ui.ui.click(button);
  await ui.ui.settle();
  assert.deepEqual(ui.reveals, [{ noteId: 42 }]);
});

test("NoteEditor read view loads owned tutorial screenshots through RichTextEditor", async (t) => {
  const ui = await loadMountedTutorialNoteEditor(t, {
    electronAPI: {
      getShareSettings: async () => ({
        share: { visibility: "private" },
        invitations: [],
        access: { my_permission: "viewer" },
      }),
    },
  });
  t.after(() => ui.unmount());
  t.mock.method(URL, "createObjectURL", () => "blob:tutorial-test/1");
  t.mock.method(URL, "revokeObjectURL", () => {});
  const { updateShareCache } = await ui.vite.ssrLoadModule("/stores/noteStore.ts");
  updateShareCache("shared-tutorial", () => ({
    share: { visibility: "private" },
    invitations: [],
    rawToken: null,
    access: { my_permission: "viewer" },
  }));
  await ui.render({
    note: { ...TUTORIAL_NOTE, cloud_id: "shared-tutorial" },
  });
  await React.act(async () => {
    await new Promise((done) => setImmediate(done));
    await new Promise((done) => setImmediate(done));
  });
  assert.ok(
    ui.imageReads.some(
      (request) => request.noteId === 42 && request.fileName === PACKAGE_REF
    ),
    "production TutorialImage path requests scoped tutorial image bytes"
  );
  const img = ui.host.querySelector(`img[alt="Step one"]`);
  assert.ok(img, "resolved tutorial screenshot is rendered in the note body");
});

test("a synced tutorial shows loading, then a missing image without offering local files", async (t) => {
  const pending = Promise.withResolvers();
  const ui = await loadMountedTutorialNoteEditor(t, {
    canReveal: false,
    electronAPI: { tutorialReadImage: () => pending.promise },
  });
  t.after(() => ui.unmount());
  await ui.render({});
  await ui.ui.settle();
  assert.match(ui.host.textContent, /Loading screenshot…/);
  pending.resolve({ success: false, code: "not_found", imageMissing: true });
  await ui.ui.settle();
  assert.match(ui.host.textContent, /Screenshot unavailable · This image hasn’t downloaded/);
  assert.doesNotMatch(ui.host.textContent, /Loading screenshot|Show tutorial files/);
});

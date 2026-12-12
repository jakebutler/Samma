const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

const modes = ["transcription", "meetingTranscription", "uploadTranscription", "cleanup",
  "dictationAgent", "noteFormatting", "chatAgent", "translation"];

for (const legacy of [false, true]) {
  test(legacy ? "hosted selections retire without choosing a paid provider" : "fresh settings use account-free inference", async (t) => {
    const initialStorage = legacy ? Object.fromEntries(modes.map((key) => [key + "Mode", "samma"])) : {};
    installBrowserGlobals(t, { initialStorage });
    const server = await createRendererServer(t);
    const { getSettings } = await server.ssrLoadModule("/stores/settingsStore.ts");
    const state = getSettings();
    assert.equal(state.isSignedIn, false);
    for (const key of modes) {
      const speech = key.toLowerCase().includes("transcription");
      assert.equal(state[key + "Mode"], legacy && speech ? "providers" : "local", key);
    }
    if (legacy) {
      for (const key of ["cloudTranscriptionProvider", "meetingCloudTranscriptionProvider", "uploadCloudTranscriptionProvider"])
        assert.equal(state[key], "needs-setup", key);
      const { resolveTranscriptionRoute } = await server.ssrLoadModule("/helpers/transcriptionRoute.ts");
      assert.equal(resolveTranscriptionRoute({settings: state}).code, "TRANSCRIPTION_SETUP_REQUIRED");
    }
    for (const key of ["cleanup", "dictationAgent", "noteFormatting", "chatAgent", "translation"]) {
      assert.equal(state[key + "Model"], "", key);
    }
    for (const key of ["useLocalWhisper", "meetingUseLocalWhisper", "uploadUseLocalWhisper"])
      assert.equal(state[key], !legacy, key);
  });
}

test("a retired provider in a BYOK slot cannot use a saved paid credential", async (t) => {
  installBrowserGlobals(t, {
    initialStorage: {
      transcriptionMode: "providers",
      cloudTranscriptionMode: "byok",
      cloudTranscriptionProvider: "samma",
      useLocalWhisper: "false",
    },
  });
  const server = await createRendererServer(t);
  const { getSettings } = await server.ssrLoadModule("/stores/settingsStore.ts");
  const { resolveTranscriptionRoute } = await server.ssrLoadModule("/helpers/transcriptionRoute.ts");
  const state = getSettings();
  assert.equal(state.cloudTranscriptionProvider, "needs-setup");
  assert.equal(resolveTranscriptionRoute({ settings: state, hasProviderKey: () => true }).code,
    "TRANSCRIPTION_SETUP_REQUIRED");
});

test("required device sign-in displays the administrator instruction before any app surface", async (t) => {
  installBrowserGlobals(t);
  const React = require("react");
  const { renderToStaticMarkup } = require("react-dom/server");
  const server = await createRendererServer(t, { mockModules: {
    "/hooks/useTheme": "export const useTheme = () => {};",
    "/stores/policyStore": "export const usePolicyStore = fn => fn({ deviceReady: true, requireSignIn: true });",
    "./App.jsx": "export default function App() { throw Error('unexpected app surface'); }",
    "./components/MeetingNotificationOverlay.tsx": "export default function Overlay() { return null; }",
    "./components/onboarding/PermissionGuideOverlay": "export const PermissionGuideOverlay = () => null;",
    "./components/onboarding/BackgroundModelDownloadTray.tsx": "export default function Tray() { return null; }",
  }});
  const { default: Router } = await server.ssrLoadModule("/AppRouter.jsx");
  assert.match(renderToStaticMarkup(React.createElement(Router)), /administrator.*RequireSignIn/);
  const en = require("../../src/locales/en/translation.json");
  assert.match(en.common.signInPolicyUnsupported, /administrator.*RequireSignIn/);
});

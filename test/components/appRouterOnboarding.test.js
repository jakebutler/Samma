const assert = require("node:assert/strict");
const test = require("node:test");
const React = require("react");
const { createRoot } = require("react-dom/client");
const {
  createRendererServer,
  installBrowserGlobals,
  installHostDom,
} = require("../lib/rendererTestHarness");

async function createRouterHarness(t, initialStorage = {}) {
  let root;
  const noteFilesRequests = [];
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });
  const { storage } = installBrowserGlobals(t, {
    initialStorage,
    window: {
      location: { search: "?control-panel=true" },
      electronAPI: {
        noteFilesSetEnabled: (...args) => {
          noteFilesRequests.push(args);
          return Promise.resolve({ success: true });
        },
      },
    },
  });
  const container = installHostDom(t);
  const state = {
    auth: { isLoaded: true, isSignedIn: false, isGracePeriodOnly: false },
    policy: {
      deviceReady: true,
      status: "managed",
      localOnly: false,
      requireSignIn: false,
      workspaceRequired: false,
      accountId: null,
    },
  };
  globalThis.__appRouterOnboardingTest = state;
  t.after(() => delete globalThis.__appRouterOnboardingTest);
  const vite = await createRendererServer(t, {
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `export const useTranslation = () => ({ t: (key) => key });`,
      "/App.jsx": `export default function App() { return null; }`,
      "/components/MeetingNotificationOverlay.tsx": `export default function MeetingNotificationOverlay() { return null; }`,
      "/components/onboarding/PermissionGuideOverlay": `export function PermissionGuideOverlay() { return null; }`,
      "/components/ReauthenticationScreen.tsx": `
        export default function ReauthenticationScreen({ requiredByDevice, onContinueWithoutAccount }) {
          return requiredByDevice && !onContinueWithoutAccount ? "required-sign-in" : "optional-sign-in";
        }
      `,
      "/components/onboarding/BackgroundModelDownloadTray.tsx": `export default function BackgroundModelDownloadTray() { return null; }`,
      "/hooks/useAuth": `export const useAuth = () => globalThis.__appRouterOnboardingTest.auth;`,
      "/hooks/useControlPanelWindowDrag": `export function useControlPanelWindowDrag() {}`,
      "/hooks/useTheme": `export function useTheme() {}`,
      "/lib/accountScopeMirror": `export function mirrorActiveAccountScope() {}`,
      "/stores/policyStore": `
        export const usePolicyStore = (selector) => selector(globalThis.__appRouterOnboardingTest.policy);
        usePolicyStore.getState = () => ({ bootstrap: async () => {} });
      `,
      "/stores/settingsStore": `
        export const useSettingsStore = {
          getState: () => ({
            noteFilesEnabled: localStorage.getItem("noteFilesEnabled") === "true",
            noteFilesPath: localStorage.getItem("noteFilesPath") ?? "",
          }),
        };
      `,
      "/lib/auth": `export async function signOut() {}`,
      "/components/ui/button": `export function Button({ children }) { return children; }`,
      "/utils/windowContext.ts": `export const isControlPanelWindow = () => true; export const isAgentWindow = () => false;`,
      "/components/ControlPanel.tsx": `export default function ControlPanel() { return "control-panel"; }`,
      "/components/agent/AgentWindow.tsx": `export default function AgentWindow() { return null; }`,
      "/services/SyncService.js": `export const syncService = { startAutoSync() {} };`,
      // Keep the flow's real persistence hook: OAuth reloads depend on its markers.
      "/components/OnboardingFlow.tsx": `
        import { useOnboardingSession } from "/components/onboarding/useOnboardingSession.ts";
        export default function OnboardingFlow() {
          const { session } = useOnboardingSession();
          return "onboarding:" + session.currentStepId;
        }
      `,
    },
  });
  const { default: AppRouter } = await vite.ssrLoadModule("/AppRouter.jsx");
  const flow = await vite.ssrLoadModule("/components/onboarding/flow.ts");
  await Promise.all([
    vite.ssrLoadModule("/components/OnboardingFlow.tsx"),
    vite.ssrLoadModule("/components/ControlPanel.tsx"),
  ]);
  root = createRoot(container);
  const render = async () => {
    await React.act(async () => {
      root.render(React.createElement(AppRouter));
    });
  };
  return {
    container,
    storage,
    flow,
    render,
    policy: state.policy,
    noteFilesRequests,
  };
}

test("the control panel requests note-file recovery once device policy is ready", async (t) => {
  const { noteFilesRequests, policy, render } = await createRouterHarness(t, {
    noteFilesEnabled: "true",
    noteFilesPath: "/tmp/note-exports",
  });
  policy.deviceReady = false;
  await render();
  assert.deepEqual(noteFilesRequests, []);

  policy.deviceReady = true;
  await render();
  await render();
  assert.deepEqual(noteFilesRequests, [[true, "/tmp/note-exports", { startup: true }]]);
});

test("removing the device restriction returns a completed installation to its panel", async (t) => {
  const { policy, container, render, storage } = await createRouterHarness(t, { onboardingCompleted: "true" });
  policy.requireSignIn = true;
  await render();
  assert.match(container.textContent, /common.signInPolicyUnsupported/);
  policy.requireSignIn = false;
  await render();
  assert.equal(container.textContent, "control-panel");
  assert.equal(storage.getItem("onboardingCompleted"), "true");
});

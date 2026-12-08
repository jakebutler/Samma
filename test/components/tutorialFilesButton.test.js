const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRendererServer, installHappyDom } = require("../lib/rendererTestHarness");

test("the completed-note action uses scoped availability and reveals only the displayed note", async (t) => {
  const win = await installHappyDom(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "samma-tutorial-files-",
    mockModules: { "react-i18next": "export const useTranslation = () => ({t: key => key});" },
  });
  const { TutorialFilesButton } = await vite.ssrLoadModule(
    "/components/notes/TutorialFilesButton.tsx"
  );
  const { createRoot } = require("react-dom/client");
  let changed,
    scope,
    local = false;
  const queries = [],
    reveals = [];
  win.electronAPI = {
    tutorialCanRevealExport: async (request) => {
      queries.push(request);
      return { success: true, canReveal: local };
    },
    tutorialRevealExport: async (request) => {
      reveals.push(request);
      return { success: false, code: "export_failed" };
    },
    onDatabaseAccountScopeChanged(cb) {
      scope = cb;
      return () => {
        scope = null;
      };
    },
    onTutorialDraftsChanged(cb) {
      changed = cb;
      return () => {
        changed = null;
      };
    },
  };
  const host = win.document.createElement("div");
  win.document.body.append(host);
  const root = createRoot(host);
  try {
    await React.act(async () =>
      root.render(React.createElement(TutorialFilesButton, { noteId: 7, className: "" }))
    );
    assert.equal(host.querySelector("button"), null);
    local = true;
    await React.act(async () => changed());
    assert.match(host.textContent, /notes.tutorialFiles.show/);
    await React.act(async () => host.querySelector("button").click());
    assert.deepEqual(reveals, [{ noteId: 7 }]);
    assert.equal(
      host.querySelector('[role="status"]').textContent,
      "notes.tutorialFiles.revealFailed"
    );
    local = false;
    await React.act(async () => scope({ accountId: "another" }));
    assert.equal(host.textContent, "");
    assert.deepEqual(queries, [{ noteId: 7 }, { noteId: 7 }, { noteId: 7 }]);
  } finally {
    await React.act(async () => root.unmount());
  }
  assert.equal(changed, null);
  assert.equal(scope, null);
});

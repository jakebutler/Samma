const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRendererServer, installHappyDom } = require("../lib/rendererTestHarness");

test("saved and unsaved confirmations default to Keep; only explicit Discard submits the selected ID", async (t) => {
  const win = await installHappyDom(t);
  const { document } = win;
  for (const name of [
    "MutationObserver",
    "NodeFilter",
    "HTMLInputElement",
    "CustomEvent",
    "MouseEvent",
    "FocusEvent",
    "getComputedStyle",
  ]) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, {
      value: name === "getComputedStyle" ? win[name].bind(win) : win[name],
      configurable: true,
      writable: true,
    });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else delete globalThis[name];
    });
  }
  const vite = await createRendererServer(t, {
    cachePrefix: "samma-tutorial-confirm-",
    mockModules: {
      "react-i18next": "export const useTranslation = () => ({ t: key => key });",
    },
  });
  const { TutorialDiscardDialog } = await vite.ssrLoadModule(
    "/components/notes/TutorialDiscardDialog.tsx"
  );
  const { createRoot } = require("react-dom/client");
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const submitted = [];
  const close = () => root.render(null);
  const open = async (props) => {
    await React.act(async () =>
      root.render(
        React.createElement(TutorialDiscardDialog, {
          id: "selected",
          onClose: close,
          onDiscard: (id) => submitted.push(id),
          ...props,
        })
      )
    );
    await React.act(() => new Promise((done) => setTimeout(done, 30)));
  };
  const button = (name) =>
    Array.from(document.querySelectorAll("button")).find(
      (b) => b.textContent === `notes.tutorialPill.${name}`
    );
  try {
    await open({ unsaved: true });
    assert.equal(document.activeElement === button("keep"), true);
    await React.act(async () => button("keep").click());
    assert.deepEqual(submitted, []);
    await open({ noteSaved: true });
    assert.ok(document.body.textContent.includes("notes.tutorialPill.discardKeepNote"));
    await React.act(async () => button("discard").click());
    assert.deepEqual(submitted, ["selected"]);
  } finally {
    await React.act(async () => root.unmount());
  }
});

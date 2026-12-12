const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { createRendererServer, installHappyDom } = require("../lib/rendererTestHarness");

test("the Sync button opens Settings at Sync", async (t) => {
  const win = await installHappyDom(t);
  const server = await createRendererServer(t, { cachePrefix: "samma-profile-menu-" });
  const { default: ProfileMenu } = await server.ssrLoadModule("/components/ProfileMenu.tsx");
  const container = win.document.createElement("div");
  const root = createRoot(container);
  const opened = [];
  try {
    await React.act(async () => root.render(React.createElement(ProfileMenu, {
      onOpenSettings: (id) => opened.push(id),
    })));
    container.querySelector('button[aria-label="sync.title"]').click();
    assert.deepEqual(opened, ["account"]);
  } finally {
    await React.act(async () => root.unmount());
  }
});

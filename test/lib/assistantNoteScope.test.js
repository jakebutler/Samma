const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("./rendererTestHarness");

// Local-only fork: workspaces are gone, so the assistant's note scope is main's
// Private alone. These tests pin that contract on the live resolver.

async function loadResolver(t, electronAPI) {
  installBrowserGlobals(t, { window: { electronAPI } });
  const vite = await createRendererServer(t, { cachePrefix: "openwhispr-assistant-scope-" });
  const mod = await vite.ssrLoadModule("/lib/assistantNoteScope.ts");
  return mod;
}

test("the scope is main's Private when main answers the private-space read", async (t) => {
  const asked = [];
  const mod = await loadResolver(t, {
    getPrivateSpaceId: async (...args) => {
      asked.push(args);
      return 9;
    },
  });
  assert.deepEqual(await mod.resolveAssistantScopeSpaceIds(), [9]);
  const scope = await mod.resolveAssistantNoteScope();
  assert.deepEqual(scope, {
    spaceIds: [9],
    privateWorkspaceId: null,
    privateCreationAllowed: false,
  });
  // One private-space read per resolve call: this test resolved twice.
  assert.deepEqual(asked, [[], []]);
});

test("with no private-space read available the scope is empty, never every space", async (t) => {
  const mod = await loadResolver(t, {});
  assert.deepEqual(await mod.resolveAssistantScopeSpaceIds(), []);
  const scope = await mod.resolveAssistantNoteScope();
  assert.deepEqual(scope, {
    spaceIds: [],
    privateWorkspaceId: null,
    privateCreationAllowed: false,
  });
});

test("a failing private-space read degrades to an empty scope instead of throwing", async (t) => {
  const mod = await loadResolver(t, {
    getPrivateSpaceId: async () => {
      throw new Error("bridge down");
    },
  });
  assert.deepEqual(await mod.resolveAssistantScopeSpaceIds(), []);
});

test("a null private-space answer reads as no scope", async (t) => {
  const mod = await loadResolver(t, { getPrivateSpaceId: async () => null });
  assert.deepEqual(await mod.resolveAssistantScopeSpaceIds(), []);
});

test("root chats and chats whose note is gone always show", async (t) => {
  const mod = await loadResolver(t, {});
  assert.equal(mod.isConversationInScope({ note_space_id: null }, []), true);
  assert.equal(mod.isConversationInScope({}, []), true);
});

test("a chat about a note inside the scope shows; outside it stays out", async (t) => {
  const mod = await loadResolver(t, {});
  assert.equal(mod.isConversationInScope({ note_space_id: 9 }, [9]), true);
  assert.equal(mod.isConversationInScope({ note_space_id: 3 }, [9]), false);
});

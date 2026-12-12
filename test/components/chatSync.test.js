const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { installHookDom } = require("../lib/rendererTestHarness");
const { setupChatTurns, deferred } = require("../lib/chatTurnHarness");

const message = (id, content) => ({ id, role: "user", content, client_message_id: "m" + id });
const chat = (...messages) => ({ id: 7, client_conversation_id: "c7", messages });

async function mount(t, surface) {
  const conversations = new Set();
  const messages = new Set();
  const listen = (handlers) => (handler) => {
    handlers.add(handler);
    return () => handlers.delete(handler);
  };
  const db = { row: chat(message(1, "First")), reads: 0, claims: 0, lists: 0, deleted: 0 };
  const fixture = await setupChatTurns(t, {
    onConversationSynced: listen(conversations),
    onMessageSynced: listen(messages),
    getAgentConversation: async () => {
      db.reads++;
      return db.row;
    },
    claimAgentConversation: async () => {
      db.claims++;
      return { owned: Boolean(db.row), conversation: db.row };
    },
    releaseAgentConversation: async () => {},
    getConversationsForNote: async () => {
      db.lists++;
      return db.row ? [db.row] : [];
    },
  });
  const root = createRoot(installHookDom(t));
  fixture.unmounts.push(async () => React.act(async () => root.unmount()));
  const { useMainChatSession } = await fixture.vite.ssrLoadModule(
    "/components/chat/useMainChatSession.ts"
  );
  const { useEmbeddedChat } = await fixture.vite.ssrLoadModule("/hooks/useEmbeddedChat.ts");
  let session;
  function Harness() {
    session =
      surface === "main"
        ? useMainChatSession(() => db.deleted++)
        : useEmbeddedChat({ noteId: 3, folderId: null, noteTitle: "Note", noteContent: "" });
    return null;
  }
  await React.act(async () => root.render(React.createElement(Harness)));
  await React.act(async () =>
    surface === "main" ? session.openConversation(7, "sidebar") : session.switchConversation(7)
  );
  const pull = async (ids, handlers = messages) => {
    await React.act(async () => {
      for (const itemId of ids)
        for (const handler of handlers) handler({ itemId, origin: "remote" });
      await new Promise((resolve) => setTimeout(resolve, 150));
    });
  };
  return { ...fixture, db, session: () => session, pull, conversations };
}

for (const surface of ["main", "note"]) {
  test(
    surface +
      " refreshes a burst once after a running and settling turn, then drops a deleted chat",
    async (t) => {
      const { db, store, session, pull, conversations, streams, writes } = await mount(t, surface);
      const setTurn = async (running, settling) =>
        React.act(async () => {
          store.useChatTurnStore.setState({
            entries: {
              "conversation:7": {
                conversationId: 7,
                submissionId: "test",
                running,
                settling,
                agentState: "streaming",
                messages: [{ id: "local", dbId: 1, content: "Live" }],
              },
            },
          });
        });
      await setTurn(true, false);
      db.row = chat(message(1, "First"), message(2, "Remote"));
      await pull(Array.from({ length: 300 }, (_, i) => "m" + i));
      assert.equal(db.reads, 0);
      assert.equal(session().messages[0].content, "Live");
      await setTurn(false, true);
      assert.equal(db.reads, 0);
      await setTurn(false, false);
      assert.equal(db.reads, 1);
      assert.equal(db.claims, 2);
      assert.deepEqual(
        session().messages.map((m) => m.content),
        ["First", "Remote"]
      );
      assert.equal(session().messages[0].id, "local");
      if (surface === "note") assert.equal(db.lists, 2);

      await pull(["unrelated"]);
      assert.equal(db.claims, 2);
      db.row = chat(message(1, "First"));
      await pull(["m2"]);
      assert.equal(session().messages.length, 1);
      db.row = null;
      await pull(["c7"], conversations);
      assert.deepEqual(session().messages, []);
      if (surface === "main") {
        assert.equal(db.deleted, 1);
        assert.equal(session().selection.kind, "new-chat");
      } else {
        assert.equal(session().activeConversationId, null);
        assert.deepEqual(session().noteConversations, []);
      }
      assert.equal(streams.length, 0);
      assert.equal(writes.length, 0);
    }
  );
}

test("a late sync read cannot reopen a chat after New chat", async (t) => {
  const { db, session, pull } = await mount(t, "main");
  const read = deferred();
  db.row = read.promise;
  await pull(["m1"]);
  await React.act(async () => session().newChat());
  await React.act(async () => read.resolve(chat(message(1, "Late"))));
  assert.equal(session().selection.kind, "new-chat");
  assert.deepEqual(session().messages, []);
  assert.equal(db.claims, 1);
});

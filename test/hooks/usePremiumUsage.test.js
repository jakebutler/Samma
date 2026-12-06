const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const {
  createRendererServer,
  installBrowserGlobals,
  installHookDom,
} = require("../lib/rendererTestHarness");

// usePremiumUsage (Phase 4c): one IPC ask per visible provider, gated to the
// key-gated visible set, with readiness reported separately from the usage
// map so the meter can hold a loading shape without blocking the picker.

async function mountHook(t, bridge) {
  let root;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });
  installBrowserGlobals(t, { window: { electronAPI: bridge } });
  const container = installHookDom(t);
  const vite = await createRendererServer(t, { cachePrefix: "openwhispr-premium-usage-" });
  const { usePremiumUsage } = await vite.ssrLoadModule("/hooks/usePremiumUsage.ts");

  let hookValue;
  function Harness({ providers }) {
    hookValue = usePremiumUsage(providers);
    return null;
  }
  root = createRoot(container);
  const render = async (providers) => {
    await React.act(async () => root.render(React.createElement(Harness, { providers })));
  };
  await render([]);
  return {
    asks: bridge.getPremiumProviderUsage ? bridge.asks : [],
    render,
    state: () => hookValue,
  };
}

const okRead = (provider) => ({
  status: "ok",
  provider,
  usage:
    provider === "assemblyai"
      ? { kind: "assemblyai", monthSeconds: 600, transcriptCount: 1 }
      : { kind: "scribe", characterCount: 100, characterLimit: 1000, resetUnix: null },
});

test("an empty visible set asks nothing and reports ready", async (t) => {
  const hook = await mountHook(t, {});
  assert.deepEqual(hook.state().usage, {});
  assert.equal(hook.state().ready, true);
});

test("one ask per visible provider, results keyed by provider", async (t) => {
  const asks = [];
  const hook = await mountHook(t, {
    asks,
    getPremiumProviderUsage: async (provider) => {
      asks.push(provider);
      return okRead(provider);
    },
  });

  await hook.render(["assemblyai", "scribe"]);

  assert.deepEqual(asks, ["assemblyai", "scribe"]);
  assert.equal(hook.state().ready, true);
  assert.deepEqual(hook.state().usage.assemblyai, okRead("assemblyai"));
  assert.deepEqual(hook.state().usage.scribe, okRead("scribe"));
});

test("a failed meter read still resolves ready with a failed result", async (t) => {
  const hook = await mountHook(t, {
    getPremiumProviderUsage: async (provider) => ({
      status: "failed",
      provider,
      reason: "unavailable",
    }),
  });

  await hook.render(["assemblyai"]);

  assert.equal(hook.state().ready, true);
  assert.equal(hook.state().usage.assemblyai.status, "failed");
});

test("a missing bridge reads as a failed meter, not an eternal spinner", async (t) => {
  const hook = await mountHook(t, {});
  await hook.render(["assemblyai"]);
  assert.equal(hook.state().ready, true);
  assert.deepEqual(hook.state().usage.assemblyai, {
    status: "failed",
    provider: "assemblyai",
    reason: "unavailable",
  });
});

test("a synchronously throwing bridge reads as a failed meter too", async (t) => {
  const hook = await mountHook(t, {
    getPremiumProviderUsage: () => {
      throw new Error("bridge failed");
    },
  });
  await hook.render(["scribe"]);
  assert.equal(hook.state().ready, true);
  assert.deepEqual(hook.state().usage.scribe, {
    status: "failed",
    provider: "scribe",
    reason: "unavailable",
  });
});

test("a provider dropping out of the visible set is not asked again", async (t) => {
  const asks = [];
  const hook = await mountHook(t, {
    asks,
    getPremiumProviderUsage: async (provider) => {
      asks.push(provider);
      return okRead(provider);
    },
  });

  await hook.render(["assemblyai", "scribe"]);
  assert.deepEqual(asks, ["assemblyai", "scribe"]);

  // Shrinking the set re-asks the survivors (main's TTL cache absorbs the
  // cost) — the property worth asserting is that the dropped provider is
  // not asked again.
  await hook.render(["assemblyai"]);
  assert.equal(asks.filter((ask) => ask === "scribe").length, 1, "the dropped provider is not re-asked");
  assert.equal(asks.at(-1), "assemblyai");
});

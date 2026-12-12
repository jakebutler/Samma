const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { createRendererServer, installHappyDom } = require("../lib/rendererTestHarness");

const { ENGLISH_I18N_MOCK } = require("../lib/happyDomDialog");

const unbound = { state: "idle", library: null, pending: 0, held: 0 };
const bound = {
  ...unbound,
  library: { name: "Samma", deviceId: "this" },
  safety: { saved: 2, total: 3 },
};

test("dot maps the binding and engine status", async () => {
  const { syncIndicator } = await import("../../src/stores/syncStore.ts");
  assert.equal(syncIndicator(unbound), null);
  for (const state of ["idle", "syncing", "offline", "needs_action"])
    assert.equal(syncIndicator({ ...bound, state }), state);
  assert.equal(syncIndicator({ ...bound, held: 1 }), "needs_action");
});

async function mount(t, status, actions = {}, english = false) {
  const win = await installHappyDom(t);
  let emit;
  win.electronAPI = {
    syncGetStatus: async () => status,
    onSyncStatusChanged(fn) {
      emit = fn;
      return () => {};
    },
    ...actions,
  };
  const vite = await createRendererServer(t, {
    cachePrefix: "samma-sync-settings-",
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": english
        ? ENGLISH_I18N_MOCK
        : "export const useTranslation = () => ({ t: (key, options) => key + (options?.name || options?.host || (options?.count ?? '')) });",
    },
  });
  const { default: Settings } = await vite.ssrLoadModule("/components/SyncSettings.tsx");
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container);
  await React.act(async () => root.render(React.createElement(Settings)));
  return {
    container,
    update: (next) => React.act(async () => emit(next)),
    click: async (text) => {
      const button = [...container.querySelectorAll("button")].find((b) => b.textContent === text);
      assert.ok(button, text);
      await React.act(async () => button.click());
    },
    close: () => React.act(async () => root.unmount()),
  };
}

test("setup follows the persisted question and checklist after authorization", async (t) => {
  const answers = [];
  const ui = await mount(t, unbound, {
    syncStartSetup: async (...args) => answers.push(args),
    syncAnswerSetup: async (...args) => answers.push(args),
  });
  try {
    await ui.click("sync.own");
    await ui.click("sync.paste");
    assert.deepEqual(answers, [[]]);
    const progress = (step, question, choices) => ({
      ...unbound,
      setup: { step, question, choices, status: question ? "waiting" : "running" },
    });
    await ui.update(progress("confirm", "confirm_create", [true, false]));
    await ui.click("sync.create");
    assert.deepEqual(answers.at(-1), ["confirm_create", true]);
    await ui.update(progress("install", null));
    assert.equal(
      ui.container.querySelector('[aria-current="step"]').textContent,
      "sync.step.install"
    );
    await ui.update(progress("release", "backend_care", [true, false]));
    await ui.click("sync.careNo");
    assert.deepEqual(answers.at(-1), ["backend_care", false]);
  } finally {
    await ui.close();
  }
});

test("import and confirmation show eligible chat and message counts, including zero", async (t) => {
  const ui = await mount(t, unbound);
  try {
    const counts = {
      notes: 1, folders: 2, dictations: 3, dictionaryWords: 4, snippets: 5, templates: 6,
      conversations: 7, messages: 123,
    };
    for (const question of ["confirm_create", "cloud_confirm", "import"]) {
      await ui.update({ ...unbound, setup: { question, status: "waiting", counts } });
      for (const key of ["dictations", "dictionaryWords", "snippets", "templates", "conversations", "messages"]) {
        assert.ok(ui.container.textContent.includes("sync.items." + key + counts[key]), key);
      }
    }
    await ui.update({
      ...unbound,
      setup: { question: "import", status: "waiting", counts: { ...counts, conversations: 0, messages: 0 } },
    });
    assert.match(ui.container.textContent, /sync.items.conversations0/);
    assert.match(ui.container.textContent, /sync.items.messages0/);
  } finally {
    await ui.close();
  }
});

test("clicked pairing link opens preview; joining requires confirmation", async (t) => {
  let joined = 0;
  const ui = await mount(
    t,
    { ...unbound, pairingAvailable: true },
    {
      syncPreviewPairingLink: async () => ({
        libraryName: "Library",
        url: "https://example.test",
        previewId: "fixture",
      }),
      syncJoinPairingLink: async () => {
        joined++;
      },
    }
  );
  try {
    assert.match(ui.container.textContent, /sync.previewLibrary/);
    assert.match(ui.container.textContent, /sync.externalPairWarning/);
    assert.match(ui.container.textContent, /sync.destinationexample.test/);
    assert.equal(joined, 0);
    await ui.click("sync.join");
    assert.equal(joined, 1);
  } finally {
    await ui.close();
  }
});

test("pasted pairing link previews and joins the same invitation", async (t) => {
  const calls = [];
  const ui = await mount(t, unbound, {
    syncPreviewPairingLink: async (link) => {
      calls.push(["preview", link]);
      return { libraryName: "Samma", url: "https://example.test", cloud: true };
    },
    syncJoinPairingLink: async (link) => calls.push(["join", link]),
  });
  try {
    await ui.click("sync.add");
    const field = ui.container.querySelector("input");
    field.value = "invitation";
    await ui.click("sync.review");
    assert.match(ui.container.textContent, /sync.destinationsync.cloud.name/);
    assert.doesNotMatch(ui.container.textContent, /externalPairWarning/);
    assert.deepEqual(calls, [["preview", "invitation"]]);
    await ui.click("sync.join");
    assert.deepEqual(calls.at(-1), ["join", "invitation"]);
  } finally {
    await ui.close();
  }
});

test("remove and turn off each require their own confirmation", async (t) => {
  const removed = [];
  let off = 0;
  const ui = await mount(t, bound, {
    syncListDevices: async () => [{ device_id: "this" }, { device_id: "other" }],
    syncRemoveDevice: async (id) => removed.push(id),
    syncTurnOff: async () => off++,
  });
  try {
    await ui.click("sync.remove");
    await ui.click("sync.cancel");
    assert.deepEqual(removed, []);
    await ui.click("sync.remove");
    await React.act(async () =>
      [...ui.container.querySelectorAll('[role="alertdialog"] button')].at(-1).click()
    );
    assert.deepEqual(removed, ["other"]);
    await ui.click("sync.turnOff");
    assert.equal(off, 0);
    await React.act(async () =>
      [...ui.container.querySelectorAll('[role="alertdialog"] button')].at(-1).click()
    );
    assert.equal(off, 1);
  } finally {
    await ui.close();
  }
});

test("configured browser setup discloses Corvo's role and surfaces a denial", async (t) => {
  let calls = 0;
  const ui = await mount(
    t,
    { ...unbound, oauthAvailable: true },
    {
      syncStartBrowserSetup: async () => {
        calls++;
        throw new Error("oauth_denied");
      },
    }
  );
  try {
    await ui.click("sync.own");
    assert.match(ui.container.textContent, /sync.oauthDisclosure/);
    await ui.click("sync.consent.link");
    assert.match(ui.container.textContent, /sync.consent.title/);
    await ui.click("sync.consent.back");
    await ui.click("sync.browser");
    assert.match(ui.container.textContent, /sync.consent.title/);
    assert.equal(calls, 0);
    await ui.click("sync.consent.continue");
    assert.equal(calls, 1);
    assert.match(
      ui.container.querySelector('[role="alert"]').textContent,
      /sync.oauthErrors.oauth_denied/
    );
  } finally {
    await ui.close();
  }
});

test("Cloud choice, code entry, consent and confirmation", async (t) => {
  let requested = false;
  const ui = await mount(
    t,
    { ...unbound, cloudAvailable: true },
    {
      syncCloudCode: async () => {
        requested = true;
      },
      syncCloudVerify: async () => {},
    }
  );
  try {
    await ui.click("sync.cloud.continue");
    ui.container.querySelector("input").value = "fixture@example.invalid";
    await ui.click("sync.cloud.send");
    assert.equal(requested, true);
    assert.equal(ui.container.querySelector("input").getAttribute("autocomplete"), "one-time-code");
    for (const question of ["cloud_consent", "cloud_confirm"]) {
      await ui.update({
        ...unbound,
        setup: {
          cloud: true,
          step: "confirm",
          status: "waiting",
          question,
          choices: [true],
          counts: { notes: 1, folders: 0 },
        },
      });
      assert.match(ui.container.textContent, new RegExp("sync.cloud." + question));
    }
  } finally {
    await ui.close();
  }
});

test("unconfigured Cloud explains the disabled choice and paired Macs cannot delete the library", async (t) => {
  const ui = await mount(t, unbound, { syncListDevices: async () => [] });
  try {
    assert.ok(
      [...ui.container.querySelectorAll("button")].find(
        (b) => b.textContent === "sync.cloud.continue"
      ).disabled
    );
    assert.match(ui.container.textContent, /sync.cloud.unconfigured/);
    await ui.update({ ...bound, library: { ...bound.library, cloud: true } });
    assert.doesNotMatch(ui.container.textContent, /sync.cloud.delete/);
    await ui.update({ ...bound, library: { ...bound.library, cloud: true, cloudOwner: true } });
    await ui.click("sync.cloud.delete");
    const dialog = ui.container.querySelector('[role="alertdialog"]');
    assert.ok(dialog.querySelector('input[type="checkbox"]'));
    assert.ok([...dialog.querySelectorAll("button")].at(-1).disabled);
  } finally {
    await ui.close();
  }
});

test("safety identifies the note and origin Mac, held storage and failed downloads", async (t) => {
  const attachmentStatus = {
    pendingUpload: [
      { noteId: "one", title: "Setup", count: 3, originDevice: "other", textSynced: true },
      { noteId: "two", title: "Edit", count: 1, originDevice: "this", textSynced: false },
    ],
    pendingManifest: [{ noteId: "four", title: "Repair" }],
    missing: [{ noteId: "three", title: "Review", count: 2, originDevice: "other" }],
    quota: { code: "library_full" },
  };
  const status = { ...bound, attachmentStatus };
  const ui = await mount(
    t,
    status,
    {
      syncListDevices: async () => [{ device_id: "other", name: "MacBook Pro" }],
    },
    true
  );
  try {
    const text = ui.container.textContent;
    assert.match(text, /Setup · Text synced · 3 images only on MacBook Pro/);
    assert.match(text, /Edit · Text pending · 1 image only on this Mac/);
    assert.match(text, /Review · 2 images not downloaded yet/);
    assert.match(text, /Repair · Couldn’t sync the image list/);
    assert.match(
      ui.container.querySelector('[role="alert"]').textContent,
      /Storage is full.*Free up space/
    );
    const { syncIndicator } = await import("../../src/stores/syncStore.ts");
    assert.equal(syncIndicator(status), "needs_action");
    await ui.update(bound);
    assert.doesNotMatch(ui.container.textContent, /only on|not downloaded|Storage is full/);
  } finally {
    await ui.close();
  }
});

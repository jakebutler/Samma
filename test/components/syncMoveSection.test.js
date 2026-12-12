const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createInstance } = require("i18next");
const translation = require("../../src/locales/en/translation.json");
const { createRendererServer, installHappyDom } = require("../lib/rendererTestHarness");

const bound = {
  state: "idle",
  library: { name: "Samma", deviceId: "this" },
  pending: 0,
  held: 0,
  cloudAvailable: true,
  move: null,
  setup: null,
};
const moving = {
  id: "move",
  role: "mover",
  state: "preparing",
  direction: "to_cloud",
  target: { mode: "cloud", region: null, libraryName: null },
  progress: { copied: 1500, total: 4006 },
  verified: false,
  pendingDevices: [],
  error: null,
  canCancel: true,
  canDeleteSource: false,
};
const own = {
  ...moving,
  direction: "to_own",
  target: { mode: "own", region: "emea", libraryName: "Library" },
};

async function mount(t, initial, actions = {}) {
  const win = await installHappyDom(t);
  const { createRoot } = require("react-dom/client");
  let emit;
  win.electronAPI = {
    syncGetStatus: async () => ({ ...bound, ...initial }),
    onSyncStatusChanged(fn) {
      emit = fn;
      return () => {};
    },
    ...actions,
  };
  const i18n = createInstance();
  await i18n.init({ lng: "en", resources: { en: { translation } } });
  win.translate = i18n.t.bind(i18n);
  const vite = await createRendererServer(t, {
    cachePrefix: "samma-sync-move-",
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": "export const useTranslation = () => ({ t: window.translate });",
    },
  });
  const { default: Settings } = await vite.ssrLoadModule("/components/SyncSettings.tsx");
  const host = win.document.createElement("div");
  win.document.body.appendChild(host);
  const root = createRoot(host);
  await React.act(async () => root.render(React.createElement(Settings)));
  const button = (text) => [...host.querySelectorAll("button")].find((b) => b.textContent === text);
  return {
    host,
    button,
    update: (move, setup = null) => React.act(async () => emit({ ...bound, move, setup })),
    click: async (text) => {
      const action = button(text);
      assert.ok(action && !action.disabled, text);
      await React.act(async () => action.click());
    },
    type: (value) =>
      React.act(async () => {
        const input = host.querySelector("input");
        Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value").set.call(
          input,
          value
        );
        input.dispatchEvent(new win.Event("input", { bubbles: true }));
      }),
    close: () => React.act(async () => root.unmount()),
  };
}

test("move to Cloud signs in before answering consent and confirmation on the move", async (t) => {
  const calls = [];
  const ui = await mount(
    t,
    {},
    {
      syncMoveStart: async (target) => calls.push(target),
      syncCloudCode: async (email) => calls.push(email),
      syncCloudVerify: async (code) => calls.push(code),
      syncMoveAnswer: async (...args) => calls.push(args),
      syncMoveCancel: async () => calls.push("cancel"),
    }
  );
  try {
    await ui.click("Move library");
    await ui.click("Continue with Samma Cloud");
    await ui.update(moving);
    await ui.type("test@example.invalid");
    await ui.click("Send code");
    await ui.type("123456");
    await ui.click("Verify code");
    for (const [question, label] of [
      ["cloud_consent", "Agree and continue"],
      ["cloud_confirm", "Connect this Mac"],
    ]) {
      await ui.update(moving, { status: "waiting", cloud: true, question, choices: [true] });
      await ui.click(label);
    }
    await ui.click("Cancel");
    assert.deepEqual(calls, [
      { mode: "cloud" },
      "test@example.invalid",
      "123456",
      ["cloud_consent", true],
      ["cloud_confirm", true],
      "cancel",
    ]);
  } finally {
    await ui.close();
  }
});

test("move to own uses the selected region and the existing setup questions and checklist", async (t) => {
  const calls = [];
  const ui = await mount(
    t,
    { library: { ...bound.library, cloud: true, cloudOwner: true } },
    {
      syncMoveStart: async (target) => calls.push(target),
      syncMoveAnswer: async (...args) => calls.push(args),
    }
  );
  try {
    await ui.click("Move library");
    assert.ok(!ui.button("Continue with Samma Cloud"));
    const select = ui.host.querySelector("select");
    await React.act(async () => {
      select.value = "emea";
      select.dispatchEvent(new globalThis.Event("change", { bubbles: true }));
    });
    await ui.click("Set up my own");
    await ui.update(own, {
      status: "waiting",
      question: "confirm_create",
      choices: [true, false],
      region: "emea",
    });
    assert.match(ui.host.textContent, /Europe, Middle East and Africa/);
    await ui.click("Create my library");
    await ui.update(own, { status: "running", step: "install" });
    assert.match(ui.host.querySelector('[aria-current="step"]').textContent, /Install/);
    await ui.update(own, { status: "waiting", question: "backend_care", choices: [true, false] });
    await ui.click(translation.sync.careNo);
    assert.deepEqual(calls, [
      { mode: "own", region: "emea" },
      ["confirm_create", true],
      ["backend_care", false],
    ]);
  } finally {
    await ui.close();
  }
});

test("progress and recovery follow move status and capabilities through activation", async (t) => {
  const calls = [];
  const ui = await mount(
    t,
    { move: own },
    {
      syncMoveResume: async () => calls.push("resume"),
      syncMoveCancel: async () => calls.push("cancel"),
      syncMoveDismiss: async () => calls.push("dismiss"),
    }
  );
  try {
    assert.match(ui.host.textContent, /Preparing to move/);
    await ui.update({ ...moving, state: "frozen" });
    assert.match(ui.host.textContent, /Other Macs can keep working/);
    await ui.update({ ...moving, state: "copying" });
    assert.ok(ui.host.textContent.includes("Moving 4,006 items"));
    assert.equal(ui.host.querySelector("progress").value, 1500);
    await ui.update({ ...moving, state: "verifying" });
    assert.match(ui.host.textContent, /Checking the copy/);
    await ui.update({ ...moving, state: "failed", error: "move_digest_mismatch" });
    await ui.click("Resume");
    await ui.click("Cancel");
    await ui.update({ ...moving, state: "aborted", canCancel: false });
    assert.match(ui.host.textContent, /Move cancelled/);
    await ui.click("Dismiss");
    await ui.update({ ...moving, state: "activated", verified: true, canCancel: false });
    assert.match(ui.host.textContent, /Switching this Mac/);
    assert.ok(!ui.button("Cancel") && !ui.button("Dismiss") && !ui.button("Delete the old copy"));
    await ui.update({ ...moving, state: "finished", verified: true, canCancel: false });
    assert.match(ui.host.textContent, /Moved and verified/);
    assert.ok(!ui.button("Delete the old copy"));
    assert.deepEqual(calls, ["resume", "cancel", "dismiss"]);
  } finally {
    await ui.close();
  }
});

test("deleting the verified source names pending Macs and requires a fresh exact confirmation", async (t) => {
  const done = {
    ...moving,
    state: "switched",
    verified: true,
    canCancel: false,
    canDeleteSource: true,
    pendingDevices: [
      { id: "a", name: "Office Mac" },
      { id: "b", name: "Home Mac" },
    ],
  };
  const calls = [];
  const ui = await mount(
    t,
    { move: done },
    {
      syncMoveDeleteSource: async (confirm) => calls.push(confirm),
      syncMoveDismiss: async () => calls.push("dismiss"),
    }
  );
  try {
    assert.match(ui.host.textContent, /Office Mac.*Home Mac/);
    assert.ok(!ui.button("Delete Cloud library"));
    const label = "Delete the old copy";
    await ui.click(label);
    await ui.type("delete");
    assert.ok(ui.button(label).disabled);
    await ui.type("DELETE");
    await ui.click("Cancel");
    await ui.click(label);
    assert.ok(ui.button(label).disabled);
    assert.deepEqual(calls, []);
    await ui.type("DELETE");
    await ui.click(label);
    await ui.update({ ...done, canDeleteSource: false });
    assert.ok(!ui.button(label));
    await ui.click("Dismiss");
    assert.deepEqual(calls, ["DELETE", "dismiss"]);
  } finally {
    await ui.close();
  }
});

test("followers switch automatically or review a new pairing link without leaving their library", async (t) => {
  const follower = { ...moving, role: "follower", canCancel: false };
  const calls = [];
  const ui = await mount(
    t,
    { move: follower },
    {
      syncPreviewPairingLink: async (link) => {
        calls.push(["preview", link]);
        return { libraryName: "Library", url: "https://example.invalid", cloud: true };
      },
      syncJoinPairingLink: async (link) => calls.push(["join", link]),
    }
  );
  try {
    assert.match(ui.host.textContent, /Your library moved to Samma Cloud. Switching this Mac…/);
    assert.ok(!ui.host.querySelector("button"));
    await ui.update({ ...follower, state: "move_repair_needed", error: "move_repair_needed" });
    assert.match(ui.host.textContent, /Pair this Mac again/);
    assert.ok(!ui.button("Resume") && !ui.button("Turn off sync on this Mac"));
    await ui.click("Add this Mac to my library");
    await ui.type("invitation");
    await ui.click("Preview library");
    assert.deepEqual(calls, [["preview", "invitation"]]);
    await ui.click("Join");
    assert.deepEqual(calls.at(-1), ["join", "invitation"]);
    await ui.update({ ...follower, state: "switched" });
    assert.match(ui.host.textContent, /This Mac now syncs with Samma Cloud/);
  } finally {
    await ui.close();
  }
});

test("move errors are actionable in IPC failures and persisted status without exposing raw errors", async (t) => {
  let code;
  const ui = await mount(
    t,
    {},
    {
      syncMoveStart: async () => {
        throw new Error("sync-move-start: " + code);
      },
    }
  );
  try {
    await ui.click("Move library");
    const errors = {
      move_in_progress: /already in progress/,
      move_target_not_empty: /empty destination/,
      move_digest_mismatch: /didn’t match/,
      move_conflict: /Another move/,
      move_not_owner: /Sign in with your Samma Cloud email on this Mac/,
      move_repair_needed: /Add this Mac to my library/,
      move_unreachable: /Check your connection/,
    };
    for (code of Object.keys(errors)) {
      await ui.click("Set up my own");
      assert.match(ui.host.querySelector('[role="alert"]').textContent, errors[code]);
    }
    code = "private_detail";
    await ui.click("Set up my own");
    assert.doesNotMatch(ui.host.textContent, /private_detail/);
    await ui.click("Cancel");
    for (const [error, message] of Object.entries(errors)) {
      await ui.update({ ...moving, state: "failed", error });
      assert.match(ui.host.querySelector('[role="alert"]').textContent, message);
    }
  } finally {
    await ui.close();
  }
});

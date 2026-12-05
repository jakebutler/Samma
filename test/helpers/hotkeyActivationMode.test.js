const test = require("node:test");
const assert = require("node:assert/strict");

require.cache[require.resolve("electron")] = {
  exports: {
    globalShortcut: {
      register: () => true,
      unregister: () => undefined,
      isRegistered: () => false,
      unregisterAll: () => undefined,
    },
    BrowserWindow: class {
      static getAllWindows() {
        return [];
      }
    },
  },
};

const HotkeyManager = require("../../src/helpers/hotkeyManager");

async function withPlatform(platform, run) {
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  try {
    return await run();
  } finally {
    Object.defineProperty(process, "platform", original);
  }
}

// globalShortcut never reports a release and re-fires on autorepeat, so a lone
// regular key held down would toggle dictation on and off. Only keys a native
// listener watches, or chords whose modifier release ends the hold, can be held.
test("macOS can hold only keys it can see released", async () => {
  await withPlatform("darwin", () => {
    const manager = new HotkeyManager();

    assert.equal(manager.supportsPushToTalk("F8"), false);
    assert.equal(manager.supportsPushToTalk("PageDown"), false);
    assert.equal(manager.supportsPushToTalk("GLOBE"), true);
    assert.equal(manager.supportsPushToTalk("RightOption"), true);
    assert.equal(manager.supportsPushToTalk("Control+R"), true);
    assert.equal(manager.supportsPushToTalk("MouseButton4"), true);
  });
});

// Off a desktop-native backend, Linux Hold runs through the bundled evdev
// listener, so the same probe that refuses to register its hotkeys must also
// report Hold unavailable — otherwise Settings offers a mode that cannot work.
// Only an initialized manager knows its backend, so these set isInitialized.
const denyProbe = (reason) => () => ({ available: false, reason });

test("linux Hold stays available when the listener can run, or when nothing probed", async () => {
  await withPlatform("linux", () => {
    const manager = new HotkeyManager();
    manager.isInitialized = true;
    manager.nativeListenerProbe = () => ({ available: true });
    assert.equal(manager.supportsPushToTalk("F8"), true);

    const unprobed = new HotkeyManager();
    unprobed.isInitialized = true;
    assert.equal(unprobed.supportsPushToTalk("F8"), true);
  });
});

// main.js restores the saved mode before initializeHotkey has chosen a backend,
// and GNOME, KDE and Hyprland hold without the listener. Refusing that early left
// the saved setting on Hold while main ran Tap, and nothing checked it again.
test("a saved Hold is not refused before the hotkey backend is known", async () => {
  const manager = new HotkeyManager();
  manager.activationMode = "tap";
  manager.currentHotkey = "F8";
  manager.nativeListenerProbe = denyProbe("input_access_denied");

  const changed = await withPlatform("linux", () => manager.setActivationMode("push"));

  assert.equal(changed, true);
  assert.equal(manager.activationMode, "push");
});

// Runs startup with `savedHotkey` in localStorage and records what the user is told.
async function startWithSavedHotkey(manager, savedHotkey) {
  const savedEnvHotkey = process.env.DICTATION_KEY;
  delete process.env.DICTATION_KEY;
  const told = { failures: [], fallbacks: [], active: [] };
  manager.notifyHotkeyFailure = (hotkey) => told.failures.push(hotkey);
  manager.notifyHotkeyFallback = (original, fallback) =>
    told.fallbacks.push({ original, fallback });
  manager.notifyActiveHotkey = (hotkey) => told.active.push(hotkey);
  manager._persistHotkeyToEnvFile = async () => undefined;
  try {
    const mainWindow = { webContents: { executeJavaScript: async () => savedHotkey } };
    await manager.loadSavedHotkeyOrDefault(mainWindow, () => undefined);
    return told;
  } finally {
    if (savedEnvHotkey === undefined) delete process.env.DICTATION_KEY;
    else process.env.DICTATION_KEY = savedEnvHotkey;
  }
}

test("startup reports a fallback against the saved hotkey when the default fails too", async () => {
  const { globalShortcut } = require("electron");
  const register = globalShortcut.register;
  globalShortcut.register = (accelerator) => accelerator === "F9";
  try {
    await withPlatform("win32", async () => {
      const manager = new HotkeyManager();
      manager.nativeListenerProbe = denyProbe("binary_missing");

      const told = await startWithSavedHotkey(manager, "Alt+F7");

      assert.equal(manager.getCurrentHotkey(), "F9");
      assert.deepEqual(told.failures, []);
      assert.deepEqual(told.fallbacks, [{ original: "Alt+F7", fallback: "F9" }]);
    });
  } finally {
    globalShortcut.register = register;
  }
});

// Voice Assistant, Translation and Meeting restore after dictation; a saved
// hotkey that no longer registers must reach the user, not just the log.
test("restore failures reach the user for a failed slot and for each refused hotkey", () => {
  const manager = new HotkeyManager();
  const failures = [];
  manager.notifyHotkeyFailure = (hotkey, result) => failures.push({ hotkey, error: result.error });

  manager.notifyRestoreFailures("RightControl", { success: false, error: "refused" });
  manager.notifyRestoreFailures("F9,Control+Alt", {
    success: true,
    failures: [{ hotkey: "Control+Alt", error: "listener" }],
  });
  manager.notifyRestoreFailures("F10", { success: true });

  assert.deepEqual(failures, [
    { hotkey: "RightControl", error: "refused" },
    { hotkey: "Control+Alt", error: "listener" },
  ]);
});

// The Voice Assistant and Translation dialogs show main's error as written, so an
// exception's own text (English, technical) must never be it.
test("a registration that throws reports the translated failure, not the exception", async () => {
  const { globalShortcut } = require("electron");
  const register = globalShortcut.register;
  globalShortcut.register = () => {
    throw new Error("conversion failed: bad accelerator");
  };
  try {
    const manager = new HotkeyManager();
    const result = await manager.registerSlot("voiceAgent", "Alt+F7", () => undefined, {
      atomic: true,
    });

    assert.equal(result.success, false);
    assert.match(result.error, /^Could not register "Alt\+F7"/);
    assert.doesNotMatch(result.error, /conversion failed/);
  } finally {
    globalShortcut.register = register;
  }
});


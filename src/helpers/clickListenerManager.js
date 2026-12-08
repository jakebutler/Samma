const { spawn } = require("child_process");
const path = require("node:path");
const fs = require("node:fs");
const debugLogger = require("./debugLogger");

// Drives the macos-click-listener native binary for a live tutorial session:
// spawns it, starts the tap on session start, and turns each `CLICK` line into
// a screenshot capture event stamped on the session clock (the click's epoch
// time minus the recorder's t0). Modeled on globeKeyManager's lifecycle.
//
// The spec's edge case lives here: when the binary reports ACCESS denied (the
// Accessibility preflight) or dies immediately, the session continues on
// manual-hotkey-only and the renderer is told why through the fallback
// callback — never a silent stop of click capture.

const BINARY_CANDIDATES = [
  (path) => path.join(__dirname, "..", "..", "resources", "bin", "macos-click-listener"),
  (path) => path.join(__dirname, "..", "..", "resources", "macos-click-listener"),
  (path) => path.join(process.resourcesPath || "", "macos-click-listener"),
  (path) => path.join(process.resourcesPath || "", "bin", "macos-click-listener"),
  (path) => path.join(process.resourcesPath || "", "resources", "macos-click-listener"),
  (path) =>
    path.join(
      process.resourcesPath || "",
      "app.asar.unpacked",
      "resources",
      "macos-click-listener"
    ),
];

function resolveListenerPath() {
  for (const candidate of BINARY_CANDIDATES) {
    try {
      const resolved = candidate(path);
      if (resolved && fs.existsSync(resolved)) return resolved;
    } catch {
      // resourcesPath is undefined outside a packaged app — try the next.
    }
  }
  return null;
}

class ClickListenerManager {
  constructor({ spawnProcess = spawn, resolvePath = resolveListenerPath } = {}) {
    this._spawn = spawnProcess;
    this._resolvePath = resolvePath;
    this._child = null;
    this._onFallback = null;
  }

  // The capture callback shares main's session allocator and pending set.
  start({ capture, onFallback }) {
    this.stop();
    this._onFallback = onFallback ?? null;

    const listenerPath = this._resolvePath();
    if (!listenerPath) {
      debugLogger.warn("Click listener binary not found; manual capture only", {}, "tutorial");
      this._onFallback?.("unavailable");
      return;
    }

    const child = this._spawn(listenerPath, [], { stdio: ["pipe", "pipe", "pipe"] });
    this._child = child;

    child.stdout.setEncoding("utf8");
    let buffered = "";
    child.stdout.on("data", (chunk) => {
      if (this._child !== child) return;
      buffered += chunk;
      const lines = buffered.split("\n");
      buffered = lines.pop();
      for (const line of lines) {
        if (this._child !== child) return;
        if (line.startsWith("ACCESS denied")) {
          debugLogger.warn("Click listener has no Accessibility access", {}, "tutorial");
          this._onFallback?.("accessibility");
          continue;
        }
        if (line === "TAP failed") {
          this._onFallback?.("unavailable");
          continue;
        }
        if (!line.startsWith("CLICK ")) continue;
        const match = /^CLICK (\d+)(?: (\d+))?$/.exec(line);
        if (!match) continue;
        const epochMs = Number(match[1]);
        const clockMs = match[2] === undefined ? undefined : Number(match[2]);
        if (
          !Number.isSafeInteger(epochMs) ||
          (clockMs !== undefined && !Number.isSafeInteger(clockMs))
        )
          continue;
        // Admit each line immediately; awaiting one screenshot here would
        // lose later clicks from this same pipe chunk when Stop arrives.
        void capture(epochMs, clockMs);
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      if (this._child !== child) return;
      debugLogger.warn("Click listener stderr", { chunk }, "tutorial");
    });
    child.on("error", (error) => {
      if (this._child !== child) return;
      debugLogger.warn("Click listener failed to spawn", { error: error.message }, "tutorial");
      this._onFallback?.("unavailable");
    });

    child.on("exit", () => {
      if (this._child !== child) return;
      this._child = null;
      this._onFallback?.("unavailable");
    });
    // A dying listener can close its pipe before Node reports process exit.
    child.stdin.on("error", () => {
      if (this._child === child) this._onFallback?.("unavailable");
    });
    child.stdin.write("start\n");
  }

  stop() {
    if (!this._child) return;
    const child = this._child;
    this._child = null;
    try {
      child.stdin.write("stop\n");
      child.stdin.end();
    } catch {
      // The listener may already be gone; killing it below settles that.
    }
    // The binary exits on EOF; give it a moment, then reap.
    setTimeout(() => {
      try {
        child.kill();
      } catch {
        // Already exited.
      }
    }, 1000).unref?.();
  }

  isActive() {
    return this._child !== null;
  }

  // Only for tests.
  _injectChild(child) {
    this._child = child;
  }
}

module.exports = { ClickListenerManager, resolveListenerPath };

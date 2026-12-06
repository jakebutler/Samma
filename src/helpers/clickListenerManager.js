const { spawn } = require("child_process");
const path = require("node:path");
const fs = require("node:fs");
const debugLogger = require("./debugLogger");
const { captureTutorialScreenshot } = require("./tutorialScreenCapture.js");
const { recordCaptureEvent } = require("./tutorialSession.js");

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
      const resolved = candidate(__dirname);
      if (resolved && fs.existsSync(resolved)) return resolved;
    } catch {
      // resourcesPath is undefined outside a packaged app — try the next.
    }
  }
  return null;
}

class ClickListenerManager {
  constructor() {
    this._child = null;
    this._onFallback = null;
  }

  /**
   * Starts the tap for a session.
   * @param {{ session: { startedAt: number, events: Array }, dir: string, targetBounds: object|null, shots: number, onFallback?: (reason: string) => void }} live
   *   the active session holder the IPC layer keeps — the manager shares its
   *   shot counter and directory with the manual-capture path.
   */
  start(live) {
    const { session, dir: sessionDir, targetBounds, onFallback } = live;
    this.stop();
    this._onFallback = onFallback ?? null;

    const listenerPath = resolveListenerPath();
    if (!listenerPath) {
      debugLogger.warn("Click listener binary not found; manual capture only", {}, "tutorial");
      this._onFallback?.("unavailable");
      return;
    }

    const child = spawn(listenerPath, [], { stdio: ["pipe", "pipe", "pipe"] });
    this._child = child;

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", async (chunk) => {
      for (const line of chunk.split("\n")) {
        if (line.startsWith("ACCESS denied")) {
          // The spec's Accessibility fallback: say so, keep the session.
          debugLogger.warn("Click listener has no Accessibility access", {}, "tutorial");
          this._onFallback?.("accessibility");
          return;
        }
        if (!line.startsWith("CLICK ")) continue;
        const epochMs = Number(line.slice("CLICK ".length));
        if (!Number.isFinite(epochMs)) continue;
        try {
          live.shots += 1;
          const capture = await captureTutorialScreenshot({
            filePath: path.join(sessionDir, `shot-${String(live.shots).padStart(4, "0")}.png`),
            targetBounds,
          });
          if (!capture) continue;
          // Stamp from the native event's own epoch time, not receipt time —
          // the click happened when it happened, not when the pipe drained.
          recordCaptureEvent(session, {
            screenshotPath: capture.filePath,
            source: "click",
            nearUniform: capture.nearUniform,
            at: epochMs,
          });
        } catch (error) {
          debugLogger.warn("Click capture failed", { error: error.message }, "tutorial");
        }
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      debugLogger.warn("Click listener stderr", { chunk }, "tutorial");
    });
    child.on("error", (error) => {
      debugLogger.warn("Click listener failed to spawn", { error: error.message }, "tutorial");
      this._onFallback?.("unavailable");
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

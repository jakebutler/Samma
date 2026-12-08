const fs = require("node:fs");
const path = require("node:path");
const { screen, desktopCapturer } = require("electron");
const debugLogger = require("./debugLogger");
const { getAccessStatus } = require("./screenContextCapture");
const { luminanceSamples, isNearUniformLuminance } = require("./tutorialScreenshotStats.js");

// Tutorial capture variant (build spec Pillar 2): unlike the dictation agent's
// 1568px JPEG payload, a tutorial screenshot is the artifact itself — full
// resolution, lossless PNG, written through to disk at capture time ("nothing
// accumulates in memory"), with the file path recorded on the session event.

/**
 * Captures the display for a tutorial session and writes it to disk.
 * @param {{ filePath: string, targetBounds?: {x:number,y:number,width:number,height:number}|null }} options
 *   filePath is the final PNG destination, chosen by the session's assets writer.
 * @returns {Promise<{ filePath: string, nearUniform: boolean } | null>} null on any
 *   failure — a failed screenshot must never end the session.
 */
async function captureTutorialScreenshot({ filePath, targetBounds = null }) {
  if (getAccessStatus() !== "granted") return null;

  try {
    const display = targetBounds
      ? screen.getDisplayMatching(targetBounds)
      : screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const sources = await desktopCapturer.getSources({
      types: ["screen"],
      thumbnailSize: { width: display.size.width, height: display.size.height },
    });
    const source = sources.find((s) => s.display_id === String(display.id)) || sources[0];
    if (!source || source.thumbnail.isEmpty()) return null;

    // DRM-blocked windows come through as near-uniform frames; flag them here
    // so the generator can warn instead of the model guessing at black art.
    const nearUniform = isNearUniformLuminance(luminanceSamples(source.thumbnail.toBitmap()));

    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, source.thumbnail.toPNG(), { mode: 0o600 });

    return { filePath, nearUniform };
  } catch (error) {
    debugLogger.warn("Tutorial screenshot capture failed", { error: error.message }, "tutorial");
    return null;
  }
}

module.exports = { captureTutorialScreenshot };

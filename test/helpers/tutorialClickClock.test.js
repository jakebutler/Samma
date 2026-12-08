const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

test(
  "the native click port is attached to the main run loop",
  { skip: process.platform !== "darwin" },
  () => {
    const source = fs.readFileSync(
      path.join(__dirname, "../../resources/macos-click-listener.swift"),
      "utf8"
    );
    const installer = source.slice(
      source.indexOf("func addTapToMainRunLoop"),
      source.indexOf("func setTapEnabled")
    );
    // A local Mach port exercises Core Foundation registration without a global event tap.
    const result = spawnSync("xcrun", ["swift", "-"], {
      input:
        "import Foundation\n" +
        installer +
        `
let port = CFMachPortCreate(kCFAllocatorDefault, { _, _, _, _ in }, nil, nil)!
precondition(addTapToMainRunLoop(port))
let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, port, 0)!
precondition(CFRunLoopContainsSource(CFRunLoopGetMain(), source, .defaultMode))
CFMachPortInvalidate(port)
`,
      encoding: "utf8",
      timeout: 60000,
    });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
  }
);

test(
  "a queued click retains its pre-sleep wall time after wake",
  { skip: process.platform !== "darwin" },
  () => {
    const source = fs.readFileSync(
      path.join(__dirname, "../../resources/macos-click-listener.swift"),
      "utf8"
    );
    const clock = source.slice(
      source.indexOf("struct ClickClock {"),
      source.indexOf("func lastSystemWake")
    );
    // Exercise the production conversion without posting clicks or sleeping the Mac.
    const result = spawnSync("xcrun", ["swift", "-"], {
      input:
        clock +
        `
var clock = ClickClock(wall: 1000, uptime: 100)
precondition(clock.epochMs(eventUptime: 108, wall: 1010, uptime: 110) == 1008000)
// Sleep at uptime 110, wake 1 hour later, deliver a pre-sleep mouse-up.
clock.observeWake(4610, wall: 4612, uptime: 112)
precondition(clock.epochMs(eventUptime: 109, wall: 4612, uptime: 112) == 1009000)
precondition(clock.epochMs(eventUptime: 111, wall: 4612, uptime: 112) == 4611000)
// A duplicate wake notification and another sleep preserve both older periods.
clock.observeWake(4610, wall: 4613, uptime: 113)
clock.observeWake(6500, wall: 6502, uptime: 202)
precondition(clock.epochMs(eventUptime: 109, wall: 6502, uptime: 202) == 1009000)
precondition(clock.epochMs(eventUptime: 199, wall: 6502, uptime: 202) == 4699000)
precondition(clock.epochMs(eventUptime: 201, wall: 6502, uptime: 202) == 6501000)
`,
      encoding: "utf8",
      timeout: 60000,
    });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
  }
);

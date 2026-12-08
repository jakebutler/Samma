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
      source.indexOf("let timebase:")
    );
    // Exercise the production conversion without posting clicks or sleeping the Mac.
    const result = spawnSync("xcrun", ["swift", "-"], {
      input:
        clock +
        `
var clock = ClickClock(wall: 1000, uptime: 100, continuous: 200, wake: 90)
func check(_ event: Double, _ uptime: Double, _ wallMs: Int64, _ clockMs: Int64) {
    let stamp = clock.timestamp(eventUptime: event, uptime: uptime)
    precondition(stamp.wallMs == wallMs && stamp.clockMs == clockMs,
                 "event=\\(event) uptime=\\(uptime): expected (\\(wallMs), \\(clockMs)), got (\\(stamp.wallMs), \\(stamp.clockMs))")
}
check(108, 110, 1008000, 208000)
clock.observeWake(110, wall: 4612, uptime: 112, continuous: 3812)
check(109, 112, 1009000, 209000)
check(111, 112, 4611000, 3811000)
clock.observeWake(110, wall: 4613, uptime: 113, continuous: 3813)
clock.observeWake(200, wall: 6502, uptime: 202, continuous: 5702)
check(109, 202, 1009000, 209000)
check(199, 202, 4699000, 3899000)
check(201, 202, 6501000, 5701000)
// Roll back to exactly the wall epoch of an earlier click.
clock.observeWake(200, wall: 6501, uptime: 203, continuous: 5703)
check(203, 203, 6501000, 5703000)
check(109, 203, 1009000, 209000)
// A subsequent real wake may have a smaller wall epoch than the previous wake.
clock.observeWake(208, wall: 6002, uptime: 210, continuous: 5900)
check(203, 210, 6501000, 5703000)
check(209, 210, 6001000, 5899000)
`,
      encoding: "utf8",
      timeout: 60000,
    });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
  }
);

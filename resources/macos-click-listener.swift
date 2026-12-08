// Tutorial click listener (build spec Pillar 2): a CGEventTap on left mouse
// clicks that reports each click's epoch-millisecond timestamp to stdout, one
// `CLICK <ms>` line per click. Built on the globe-listener pattern — a session
// event tap fed from stdin commands, events as stdout lines — but listen-only:
// it never suppresses or modifies any event, and it reports its Accessibility
// access state up front so tutorial mode can fall back to manual-hotkey-only
// and say so in the UI instead of failing silently.
//
// stdin protocol: "start\n" enables the tap, "stop\n" disables it, EOF exits.
// stdout protocol: "ACCESS granted|denied" once at launch, then `CLICK <ms>`
// per click while enabled.

import CoreGraphics
import Foundation

func emit(_ line: String) {
    print(line)
    fflush(stdout)
}

// The tap only observes, so listen-only access is the thing to preflight.
let accessGranted = CGPreflightListenEventAccess()
emit("ACCESS \(accessGranted ? "granted" : "denied")")

// Declared before the callback: the tap-disable recovery needs the port, and a
// closure cannot reference the constant its own creation initializes.
var tapPort: CFMachPort?

func setTapEnabled(_ enabled: Bool) {
    guard let tapPort else { return }
    CGEvent.tapEnable(tap: tapPort, enable: enabled)
}

if accessGranted {
    let clickMask =
        (1 << CGEventType.leftMouseDown.rawValue) |
        (1 << CGEventType.leftMouseUp.rawValue)

    tapPort = CGEvent.tapCreate(
        tap: .cgSessionEventTap,
        place: .headInsertEventTap,
        options: .listenOnly,
        eventsOfInterest: CGEventMask(clickMask),
        callback: { _, type, event, _ in
            // A tap the system disabled (timeout, user input) re-enables on the
            // next callback — the same recovery the globe-listener runs.
            if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
                if let tapPort {
                    CGEvent.tapEnable(tap: tapPort, enable: true)
                }
                return Unmanaged.passUnretained(event)
            }
            // A click is the release: drags hold the button down through the
            // whole gesture; the burst window in main collapses what remains.
            if type == .leftMouseUp {
                // Both event time and Dispatch uptime pause during sleep. Subtract
                // the event's age from the current wall clock on every callback.
                let now = DispatchTime.now().uptimeNanoseconds
                let age = now >= event.timestamp ? now - event.timestamp : 0
                let epochMs = Int64(Date().timeIntervalSince1970 * 1000) - Int64(age / 1_000_000)
                emit("CLICK \(epochMs)")
            }
            return Unmanaged.passUnretained(event)
        },
        userInfo: nil
    )

    if tapPort == nil {
        emit("TAP failed")
    }
}

// Drain stdin commands on a background queue; the tap runs on the main runloop.
let stdinQueue = DispatchQueue(label: "click-listener-stdin")
stdinQueue.async {
    while let line = readLine() {
        switch line.trimmingCharacters(in: .whitespaces) {
        case "start":
            setTapEnabled(true)
            emit("STATE started")
        case "stop":
            setTapEnabled(false)
            emit("STATE stopped")
        default:
            continue
        }
    }
    exit(0)
}

CFRunLoopRun()

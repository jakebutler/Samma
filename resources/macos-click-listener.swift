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

import AppKit
import CoreGraphics
import Foundation

// A mouse-up can sit in the event queue over sleep. Quartz uptime excludes
// that sleep; wall time includes it. Keep the wall-to-uptime offset from each
// awake period and select it using the event timestamp, not its delivery time.
struct ClickClock {
    private var wakes: [(uptime: Double, previousOffset: Double)] = []
    private var awakeOffset: Double
    private var lastWake: Double

    init(wall: Double, uptime: Double) {
        awakeOffset = wall - uptime
        lastWake = wall
    }

    mutating func observeWake(_ wake: Double?, wall: Double, uptime: Double) {
        guard let wake, wake <= wall else { return }
        let offset = wall - uptime
        if wake > lastWake {
            wakes.append((uptime: wake - offset, previousOffset: awakeOffset))
            lastWake = wake
        }
        awakeOffset = offset
    }

    func epochMs(eventUptime: Double, wall: Double, uptime: Double) -> Int64 {
        let eventTime = min(eventUptime, uptime)
        let offset = wakes.first { eventTime < $0.uptime }?.previousOffset ?? (wall - uptime)
        return Int64((eventTime + offset) * 1000)
    }
}

func lastSystemWake() -> Double? {
    var wake = timeval()
    var size = MemoryLayout<timeval>.size
    guard sysctlbyname("kern.waketime", &wake, &size, nil, 0) == 0 else { return nil }
    return Double(wake.tv_sec) + Double(wake.tv_usec) / 1_000_000
}

var clickClock = ClickClock(wall: Date().timeIntervalSince1970,
                           uptime: Double(DispatchTime.now().uptimeNanoseconds) / 1e9)

// Record wake boundaries even if the user does not click between sleeps.
// The event callback also checks the kernel's last wake in case it runs first.
let wakeObserver = NSWorkspace.shared.notificationCenter.addObserver(
    forName: NSWorkspace.didWakeNotification, object: nil, queue: .main
) { _ in
    clickClock.observeWake(lastSystemWake(), wall: Date().timeIntervalSince1970,
                           uptime: Double(DispatchTime.now().uptimeNanoseconds) / 1e9)
}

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

func addTapToMainRunLoop(_ tap: CFMachPort) -> Bool {
    guard let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0) else { return false }
    CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
    return CFRunLoopContainsSource(CFRunLoopGetMain(), source, .defaultMode)
}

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
                let wake = lastSystemWake()
                let wall = Date().timeIntervalSince1970
                let uptime = Double(DispatchTime.now().uptimeNanoseconds) / 1e9
                clickClock.observeWake(wake, wall: wall, uptime: uptime)
                let epochMs = clickClock.epochMs(eventUptime: Double(event.timestamp) / 1e9,
                                                 wall: wall, uptime: uptime)
                emit("CLICK \(epochMs)")
            }
            return Unmanaged.passUnretained(event)
        },
        userInfo: nil
    )

    if let tap = tapPort, addTapToMainRunLoop(tap) {
        setTapEnabled(false) // stdin's start command begins admission.
    } else {
        if let tap = tapPort { CFMachPortInvalidate(tap) }
        tapPort = nil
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

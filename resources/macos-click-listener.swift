// Tutorial click listener (build spec Pillar 2): a CGEventTap on left mouse
// clicks that reports the wall and continuous milliseconds to stdout, one
// `CLICK <wallMs> <clockMs>` line per click. Built on the globe-listener pattern — a session
// event tap fed from stdin commands, events as stdout lines — but listen-only:
// it never suppresses or modifies any event, and it reports its Accessibility
// access state up front so tutorial mode can fall back to manual-hotkey-only
// and say so in the UI instead of failing silently.
//
// stdin protocol: "start\n" enables the tap, "stop\n" disables it, EOF exits.
// stdout protocol: "ACCESS granted|denied" once at launch, then `CLICK <wallMs> <clockMs>`
// per click while enabled.

import AppKit
import CoreGraphics
import Foundation

// Quartz timestamps count awake time. Main and the renderer use libuv's Mac
// clock (mach_continuous_time). Keep both offsets for delayed pre-wake events.
struct ClickClock {
    private typealias Offsets = (wall: Double, continuous: Double)
    private var wakes: [(uptime: Double, previous: Offsets)] = []
    private var offsets: Offsets
    private var lastWake: Double?

    init(wall: Double, uptime: Double, continuous: Double, wake: Double?) {
        offsets = (wall - uptime, continuous - uptime)
        lastWake = wake
    }

    mutating func observeWake(_ wake: Double?, wall: Double, uptime: Double, continuous: Double) {
        if let wake, wake != lastWake {
            wakes.append((uptime: wake, previous: offsets))
            lastWake = wake
        }
        offsets = (wall - uptime, continuous - uptime)
    }

    func timestamp(eventUptime: Double, uptime: Double) -> (wallMs: Int64, clockMs: Int64) {
        let eventTime = min(eventUptime, uptime)
        let origin = wakes.first { eventTime < $0.uptime }?.previous ?? offsets
        return (Int64((eventTime + origin.wall) * 1000), Int64((eventTime + origin.continuous) * 1000))
    }
}

let timebase: mach_timebase_info_data_t = {
    var info = mach_timebase_info_data_t()
    mach_timebase_info(&info)
    return info
}()

func seconds(_ ticks: UInt64) -> Double {
    return Double(ticks) * Double(timebase.numer) / Double(timebase.denom) / 1e9
}

// The wake boundary is in mach_absolute_time ticks, the same awake clock as
// the Quartz event. A wall-clock edit cannot move this boundary.
func lastSystemWake() -> Double? {
    var wake: UInt64 = 0
    var size = MemoryLayout.size(ofValue: wake)
    guard sysctlbyname("kern.wake_abs_time", &wake, &size, nil, 0) == 0 else { return nil }
    return seconds(wake)
}

var clickClock = ClickClock(wall: Date().timeIntervalSince1970,
                           uptime: Double(DispatchTime.now().uptimeNanoseconds) / 1e9,
                           continuous: seconds(mach_continuous_time()), wake: lastSystemWake())

// Record wake boundaries even if the user does not click between sleeps.
// The event callback also checks the kernel's last wake in case it runs first.
let wakeObserver = NSWorkspace.shared.notificationCenter.addObserver(
    forName: NSWorkspace.didWakeNotification, object: nil, queue: .main
) { _ in
    clickClock.observeWake(lastSystemWake(), wall: Date().timeIntervalSince1970,
                           uptime: Double(DispatchTime.now().uptimeNanoseconds) / 1e9, continuous: seconds(mach_continuous_time()))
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
                clickClock.observeWake(wake, wall: wall, uptime: uptime, continuous: seconds(mach_continuous_time()))
                let stamp = clickClock.timestamp(eventUptime: Double(event.timestamp) / 1e9, uptime: uptime)
                emit("CLICK \(stamp.wallMs) \(stamp.clockMs)")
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

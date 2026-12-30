import Foundation
import IOKit.pwr_mgt

/// Tracks connected viewers: keeps the Mac (and its display) awake while anyone is connected, and locks the
/// screen when the last one leaves if configured.
public enum SessionManager {
    private static let lock = NSLock()
    private static var sessions: [ClientSession] = []
    private static var assertion: IOPMAssertionID = 0
    private static var activityAssertion: IOPMAssertionID = 0
    /// The engine is an app with no window to macOS, which slows such apps down when nothing seems to need them (App
    /// Nap: late timers, low priority). Not while someone is connected.
    private static var busy: NSObjectProtocol?
    private static var changedHandlers: [() -> Void] = []

    public static var active: [ClientSession] { lock.lock(); defer { lock.unlock() }; return sessions }

    /// Until when a session in control was congested lately: watch streams give way meanwhile (WatchFlow).
    private static var controlCongestedUntilUs: Int64 = 0

    /// A session in control is congested (its bitrate is coming down): watch streams on this computer back off too.
    static func noteControlCongestion(nowUs: Int64) {
        lock.lock(); controlCongestedUntilUs = nowUs + 2_000_000; lock.unlock()
    }

    static func controlCongested(nowUs: Int64) -> Bool {
        lock.lock(); defer { lock.unlock() }
        return nowUs < controlCongestedUntilUs
    }

    public static func onChanged(_ fn: @escaping () -> Void) {
        lock.lock(); changedHandlers.append(fn); lock.unlock()
    }

    static func register(_ s: ClientSession) {
        if let id = s.device?.id, id.hasPrefix("guest:") { SupportService.shared.sessionStarted(id) }
        lock.lock()
        // The same viewer again, on a new connection, while its old one still waits out its 20 s of silence (it
        // dropped without closing: a phone that changed networks mid-drag). What the old one holds is let go, or this
        // one's first moves would drag with it and its first click would only end that drag.
        let stale = sessions.filter { $0 !== s && $0.device?.id != nil && $0.device?.id == s.device?.id }
        sessions.append(s)
        if busy == nil {
            busy = ProcessInfo.processInfo.beginActivity(options: [.userInitiatedAllowingIdleSystemSleep, .latencyCritical], reason: "A viewer is connected")
        }
        if assertion == 0 {
            IOPMAssertionCreateWithName(kIOPMAssertionTypePreventUserIdleDisplaySleep as CFString, IOPMAssertionLevel(kIOPMAssertionLevelOn),
                                        "Headroom: a viewer is connected" as CFString, &assertion)
            Log.debug("power", "keeping system and display awake while viewers are connected")
        }
        // Wake the display if it was asleep (like moving the mouse).
        IOPMAssertionDeclareUserActivity("Headroom viewer connected" as CFString, kIOPMUserActiveLocal, &activityAssertion)
        let handlers = changedHandlers
        lock.unlock()
        for old in stale { old.releaseHeldInput() }
        Displays.testDisplayWake()
        handlers.forEach { $0() }
        peopleChanged()
    }

    static func unregister(_ s: ClientSession) {
        if let id = s.device?.id, id.hasPrefix("guest:") { SupportService.shared.sessionEnded(id) }
        lock.lock()
        sessions.removeAll { $0 === s }
        let last = sessions.isEmpty
        if last && assertion != 0 {
            IOPMAssertionRelease(assertion)
            assertion = 0
        }
        if last, let b = busy { ProcessInfo.processInfo.endActivity(b); busy = nil }
        let handlers = changedHandlers
        lock.unlock()
        handlers.forEach { $0() }
        peopleChanged()
        if last && ConfigStore.current.lockOnDisconnect {
            Log.info("session", "last viewer left; locking the screen")
            InputInjector.shared.lockScreen()
        }
    }

    /// Wakes the display, and the Mac from a dark wake, as moving the mouse would: a viewer is waiting to see it.
    static func wakeDisplay() {
        lock.lock()
        IOPMAssertionDeclareUserActivity("Headroom viewer waiting for the display" as CFString, kIOPMUserActiveLocal, &activityAssertion)
        lock.unlock()
        Displays.testDisplayWake()
    }

    /// Tells every session who is connected now (the "people" message: each viewer shows who joined and who left).
    static func peopleChanged() {
        let all = active.filter { $0.person != nil }
        let people = all.map { s -> JSONObject in (s.person?.json ?? [:]).merging(["id": s.id]) { _, new in new } }
        for s in all { s.sendPeople(people) }
    }

    public static func disconnectDevice(_ deviceId: String) {
        for s in active where s.device?.id == deviceId { s.disconnect("device revoked") }
    }

    /// What a session may do changed (a guest's rights, or this computer's settings): tell the running sessions.
    public static func rightsChanged(_ deviceId: String? = nil) {
        for s in active where deviceId == nil || s.device?.id == deviceId { s.applyRights() }
        let handlers = { lock.lock(); defer { lock.unlock() }; return changedHandlers }()
        handlers.forEach { $0() }
    }
}

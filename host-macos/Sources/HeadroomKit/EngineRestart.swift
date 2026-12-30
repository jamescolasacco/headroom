import Foundation

/// Starting the engine again when something only a new process can put right has broken: the menu-bar app starts it again
/// within a second (EngineManager), and viewers come back by themselves. What the person at the computer would do by
/// hand; so it's rare, and never a loop.
enum EngineRestart {
    /// Not again within this long, and at most this often a day.
    static let apartSeconds: Double = 600
    static let aDay = 4
    /// Any code but 2 ("the ports are taken") has the app start the engine again; this one says why in its log.
    static let exitCode: Int32 = 75

    private static var file: String { (Paths.dataDir as NSString).appendingPathComponent("engine-restarts.json") }

    /// Whether another restart is due, given the ones before (seconds since 1970).
    static func allowed(_ now: Double, after past: [Double]) -> Bool {
        let recent = past.filter { $0 <= now && now - $0 < 86_400 }
        return recent.count < aDay && !recent.contains { now - $0 < apartSeconds }
    }

    /// (It's asked for again every few seconds while the trouble lasts.)
    private static func refuse(_ what: String) {
        let now = Clock.nowMs
        let due = saidNextMs.with { next -> Bool in
            guard now >= next else { return false }
            next = now + Int64(apartSeconds * 1000)
            return true
        }
        if due { Log.warn("main", what) }
    }
    private static let saidNextMs = Locked<Int64>(0)

    /// Restarts the engine, or says no (nothing would start it again, or it was restarted for this lately).
    static func request(_ why: String) -> Bool {
        guard let parent = ProcessInfo.processInfo.environment["HEADROOM_PARENT_PID"].flatMap(Int32.init), parent > 1, getppid() == parent else {
            refuse("the engine should be started again (\(why)), but nothing here would start it")
            return false
        }
        let now = Date().timeIntervalSince1970
        let past = (try? Data(contentsOf: URL(fileURLWithPath: file))).flatMap { try? JSONDecoder().decode([Double].self, from: $0) } ?? []
        guard allowed(now, after: past) else {
            refuse("not starting the engine again so soon (\(why))")
            return false
        }
        let kept = (past + [now]).filter { now - $0 < 86_400 }
        guard let data = try? JSONEncoder().encode(kept), (try? Paths.writePrivate(data, to: file)) != nil else { return false } // without a record it could loop
        Log.warn("main", "starting the engine again: \(why)")
        Engine.restart(code: exitCode)
        return true
    }
}

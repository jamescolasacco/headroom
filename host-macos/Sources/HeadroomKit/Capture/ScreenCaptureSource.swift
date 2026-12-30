import CoreGraphics
import CoreVideo
import Foundation
import ScreenCaptureKit

/// The capture of one display (ScreenCaptureStream), kept going: started again when it stops, when the display changes in
/// a way it can't follow, and when it has died without saying so (CaptureWatchdog). It only delivers a frame when the
/// screen changed, which is exactly the "send only when something moved" model the pipeline wants. The cursor is left
/// out of the video; CursorTracker sends it separately.
final class ScreenCaptureSource: CaptureSource {
    private let outputQueue = DispatchQueue(label: "headroom.capture", qos: .userInteractive)
    private let around: Surroundings
    private let timer: DispatchSourceTimer

    /// What it takes from the Mac around it (tests: a pretend one).
    struct Surroundings {
        var find: (String) -> MonitorInfo? = { Displays.find($0) }
        var permitted: () -> Bool = { CGPreflightScreenCaptureAccess() }
        /// Nothing to capture: the display sleeps, or another user's desktop is in front (fast user switching).
        var asleep: (MonitorInfo) -> Bool = {
            CGDisplayIsAsleep($0.displayID) != 0 || (CGSessionCopyCurrentDictionary() as? [String: Any])?["kCGSSessionOnConsoleKey"] as? Bool == false
        }
        var makeStream: (MonitorInfo, DispatchQueue) -> DisplayStream = { ScreenCaptureStream($0, queue: $1) }
        var restartEngine: (String) -> Bool = { EngineRestart.request($0) }
        var lastInputMs: () -> Int64 = { InputInjector.shared.lastInputMs.get }
        /// How often to look whether the capture is still alive.
        var checkMs = 500
    }

    // Under `stateLock`.
    private let stateLock = NSLock()
    private var stream: DisplayStream?
    private var stopped = false
    private var failures = 0
    private var restartPending = false
    private var watchdog = CaptureWatchdog()
    private var pictures = 0, unchanged = 0, startedMs: Int64 = 0

    private var reconfigToken: Int?

    init(monitor: MonitorInfo, around: Surroundings = Surroundings()) {
        self.around = around
        timer = DispatchSource.makeTimerSource(queue: DispatchQueue(label: "headroom.capture.watch", qos: .utility))
        super.init(monitor: monitor)
    }

    override func start() {
        super.start()
        reconfigToken = DisplayReconfiguration.add { [weak self] in self?.displaysChanged() }
        timer.setEventHandler { [weak self] in self?.check() }
        timer.schedule(deadline: .now() + .milliseconds(around.checkMs), repeating: .milliseconds(around.checkMs), leeway: .milliseconds(around.checkMs / 5))
        timer.resume()
        Task { await self.startStream() }
    }

    override func stop() {
        super.stop()
        if let t = reconfigToken { DisplayReconfiguration.remove(t) }
        timer.cancel()
        stateLock.withLock { stopped = true }
        letGo()
    }

    /// Returns false if the source was stopped.
    private func beginAttempt() -> Bool {
        stateLock.withLock {
            restartPending = false
            return !stopped
        }
    }

    /// The stream being started becomes the one in use; false if the source was stopped meanwhile.
    private func adopt(_ s: DisplayStream) -> Bool {
        stateLock.withLock {
            if stopped { return false }
            stream = s
            startedMs = Clock.nowMs
            pictures = 0; unchanged = 0
            return true
        }
    }

    /// Stops the stream in use, if any, and keeps it until it has stopped.
    private func letGo() {
        let (s, seen): (DisplayStream?, String?) = stateLock.withLock {
            defer { stream = nil; watchdog.ended() }
            guard pictures + unchanged > 0 else { return (stream, nil) }
            return (stream, "\(pictures) pictures (\(unchanged) times unchanged) in \(String(format: "%.1f", Double(Clock.nowMs - startedMs) / 1000)) s")
        }
        // (What it still sends is ignored: it isn't `stream` any more. Its callbacks stay set, as it may be in one of them
        // right now.)
        guard let s else { return }
        // What the capture gave: a stream that froze shows here (one picture in 20 s).
        if let seen { log(.info, "\(monitor.id): stopped after \(seen)") }
        RetiringStreams.retire(s) { await s.stop() }
    }

    private func startStream() async {
        guard beginAttempt() else { return }

        // Re-resolve the display every time: resolution or arrangement may have changed.
        guard let current = around.find(monitor.id) else {
            setStatus(.unavailable, detail: "display disconnected")
            scheduleRestart()
            return
        }
        updateMonitor(current)
        if !around.permitted() {
            setStatus(.unavailable, detail: Permissions.screenRecordingHint)
            scheduleRestart(after: 3)
            return
        }
        await run(around.makeStream(current, outputQueue), current)
    }

    /// Starts `s` and puts it to use.
    private func run(_ s: DisplayStream, _ current: MonitorInfo) async {
        // In use from here on: its first picture can come before `start` has returned.
        guard adopt(s) else { return }
        s.onFrame = { [weak self, weak s] image, capturedUs in
            guard let self, let s else { return }
            let ours = self.stateLock.withLock {
                guard self.stream === s else { return false }
                self.watchdog.called(Clock.nowMs, picture: image != nil)
                if image != nil { self.pictures += 1 } else { self.unchanged += 1 }
                return true
            }
            if ours, let image { self.publish(image, capturedUs: capturedUs) }
        }
        s.onStopped = { [weak self, weak s] error in
            guard let self, let s else { return }
            let ns = error as NSError
            Log.warn("capture", "\(self.monitor.id): stream stopped: \(ns.domain) \(ns.code) \(ns.localizedDescription)")
            guard self.stateLock.withLock({ self.stream === s }) else { return }
            self.letGo()
            self.setStatus(.unavailable, detail: ns.code == SCStreamError.userDeclined.rawValue ? Permissions.screenRecordingHint : "capture stopped; retrying")
            self.scheduleRestart()
        }
        do {
            try await s.start()
            let ours = stateLock.withLock {
                guard stream === s else { return false }
                failures = 0
                watchdog.started(Clock.nowMs)
                if pictures > 0 { watchdog.called(Clock.nowMs, picture: true) } // it was quicker than `start`'s answer
                return true
            }
            guard ours else { return } // stopped meanwhile: letGo sees to it
            log(.info, "\(current.id) (\(current.name)) capturing \(current.width)x\(current.height) @\(Int(current.refreshHz)) Hz, scale \(current.scale)")
            setStatus(.ok)
        } catch {
            let action: CaptureWatchdog.Action? = stateLock.withLock {
                guard stream === s else { return nil }
                return error is TimeLimitExceeded ? watchdog.startTimedOut() : CaptureWatchdog.Action.none
            }
            guard let action else { return }
            letGo()
            let ns = error as NSError
            let detail: String
            if case ScreenCaptureStream.StartError.notShareable = error {
                detail = "display not shareable"
            } else if ns.domain == SCStreamErrorDomain, ns.code == SCStreamError.userDeclined.rawValue {
                detail = Permissions.screenRecordingHint
            } else {
                detail = error is TimeLimitExceeded ? "the capture didn't start; retrying" : ns.localizedDescription
            }
            Log.warn("capture", "\(current.id): could not start capture: \(error is TimeLimitExceeded ? "\(error)" : "\(ns.domain) \(ns.code) \(ns.localizedDescription)")")
            setStatus(.unavailable, detail: detail)
            if case .restartEngine(let why) = action, around.restartEngine(why) { return }
            scheduleRestart()
        }
    }

    private func scheduleRestart(after seconds: Double? = nil) {
        stateLock.lock()
        if stopped || restartPending { stateLock.unlock(); return }
        restartPending = true
        failures += 1
        let delay = seconds ?? min(5, 0.5 * Double(failures))
        stateLock.unlock()
        DispatchQueue.global().asyncAfter(deadline: .now() + delay) { [weak self] in
            Task { await self?.startStream() }
        }
    }

    private func displaysChanged() {
        guard let m = around.find(monitor.id) else { return }
        guard m.width != monitor.width || m.height != monitor.height || m.refreshHz != monitor.refreshHz else {
            updateMonitor(m) // position/arrangement only: cursor mapping follows, the stream doesn't change
            return
        }
        Log.info("capture", "\(m.id): display mode changed to \(m.width)x\(m.height)")
        updateMonitor(m)
        bumpGeneration()
        guard let s = stateLock.withLock({ stream }) else { return }
        Task { [weak self] in
            do { try await s.update(m) } catch {
                Log.warn("capture", "reconfigure failed (\(error)); restarting stream")
                self?.restartStream()
            }
        }
    }

    /// The picture on the viewers' screens stays until the new stream brings its first.
    private func restartStream() {
        letGo()
        scheduleRestart(after: 0)
    }

    // ------------------------------------------------------------------ is it still alive?

    /// When captures keep dying and the engine can't be started again, each still brings one picture: the same few lines
    /// every two seconds, so only for the first ones.
    private func log(_ level: Log.Level, _ what: String) {
        let again = stateLock.withLock { watchdog.dead > CaptureWatchdog.deadInARow }
        if again { Log.debug("capture", what) } else if level == .warn { Log.warn("capture", what) } else { Log.info("capture", what) }
    }

    private func check() {
        let asleep = around.asleep(monitor)
        let input = around.lastInputMs()
        guard let (s, action) = stateLock.withLock({
            stream.map { ($0, watchdog.tick(Clock.nowMs, asleep: asleep, canProbe: $0.canSnapshot, inputMs: input)) }
        }) else { return }
        switch action {
        case .none: break
        case .probe:
            let asked = Clock.nowMs
            Task(priority: .utility) { [weak self] in
                let image = await s.snapshot()
                guard let self else { return }
                self.stateLock.withLock {
                    if self.stream === s { self.watchdog.probed(Clock.nowMs, askedMs: asked, image) }
                }
            }
        case .restart(let why):
            log(.warn, "\(monitor.id): the capture went quiet (\(why)); starting it again")
            restartStream()
        case .restartEngine(let why):
            log(.warn, "\(monitor.id): the capture keeps going quiet (\(why))")
            if !around.restartEngine(why) { restartStream() }
        }
    }
}

/// Fans CoreGraphics display-reconfiguration callbacks (resolution changes, displays plugged in) out to listeners.
enum DisplayReconfiguration {
    private static let lock = NSLock()
    private static var listeners: [Int: () -> Void] = [:]
    private static var next = 1
    private static var registered = false
    private static var pending = false

    static func add(_ fn: @escaping () -> Void) -> Int {
        lock.lock(); defer { lock.unlock() }
        let t = next
        next += 1
        listeners[t] = fn
        if !registered {
            registered = true
            CGDisplayRegisterReconfigurationCallback({ _, flags, _ in
                // Called once per display before and after the change; act once, after it settles.
                if flags.contains(.beginConfigurationFlag) { return }
                DisplayReconfiguration.coalesce()
            }, nil)
        }
        return t
    }

    static func remove(_ t: Int) {
        lock.lock(); listeners[t] = nil; lock.unlock()
    }

    private static func coalesce() {
        lock.lock()
        if pending { lock.unlock(); return }
        pending = true
        lock.unlock()
        DispatchQueue.global().asyncAfter(deadline: .now() + 0.3) {
            lock.lock()
            pending = false
            let ls = Array(listeners.values)
            lock.unlock()
            for l in ls { l() }
        }
    }
}

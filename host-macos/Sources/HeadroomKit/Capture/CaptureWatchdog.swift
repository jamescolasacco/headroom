import Foundation

/// Tells a capture that died without saying so from a screen on which nothing changes.
///
/// ScreenCaptureKit can go quiet with no error: the first picture arrives and nothing after it, whatever happens on
/// screen. In an engine that has run for days, every capture it then starts ends the same way until the engine itself is
/// started again (macOS 27.3; three times in one week of logs, always after 40+ hours). A still screen looks exactly
/// the same from here, so when no picture has come for a moment the screen is looked at another way: a small snapshot
/// (`probe`), and another one a little later. They differ and the capture still said nothing: it's dead.
///
/// Pure (times in ms, any clock), so the rules are tested without a screen: ScreenCaptureSource feeds and obeys it.
struct CaptureWatchdog {
    enum Action: Equatable {
        case none
        /// Take a small snapshot of the screen and hand it to `probed`.
        case probe
        /// Start the capture again.
        case restart(String)
        /// Starting it again didn't help: the engine has to be.
        case restartEngine(String)
    }

    /// No picture for this long: look whether the screen changed.
    static let stillMs: Int64 = 1500
    /// Sooner while there has been only one picture, or the capture before died: that's how they die, and what's compared
    /// with has to be from before the viewer's first click.
    static let stillAgainMs: Int64 = 300
    /// Between two looks: longer and longer while the screen really is still, and from the start again after a click or a
    /// key, which is when it's expected to change.
    static let probeGapsMs: [Int64] = [1000, 2000, 4000, 7000, 10_000]
    /// The first few after a capture that died come this soon after one another: the next one may have died too.
    static let probeGapAgainMs: Int64 = 700
    static let probesAgain = 6
    /// A picture of the change may still be on its way this long after the snapshot that shows it.
    static let settleMs: Int64 = 500
    /// A capture always starts with a picture, unless the display is asleep.
    static let firstPictureMs: Int64 = 5000
    /// Nothing at all from the capture, and no snapshot to tell why: start it again after this long, then twice as long.
    static let silentMs: Int64 = 10_000
    static let silentMaxMs: Int64 = 60_000
    /// This many captures in a row that died: the engine's own connection to the capture service is what's broken.
    static let deadInARow = 3
    /// A capture that brought pictures for this long was fine.
    static let healthyMs: Int64 = 30_000

    private var running = false
    private var startedMs: Int64 = 0
    private var lastCallbackMs: Int64 = 0
    private var lastPictureMs: Int64 = 0
    private var pictures = 0
    private var inputMs: Int64 = 0

    // Since the last picture:
    private var before: Data?           // what the screen looked like
    private var changedAtMs: Int64?     // a snapshot that differs from it
    private var probes = 0
    private var probing = false
    private var nextProbeMs: Int64 = 0
    private var failedProbes = 0

    // Over captures:
    private(set) var dead = 0
    private var silentRestarts = 0
    private var failedStarts = 0

    /// A capture started.
    mutating func started(_ now: Int64) {
        running = true
        startedMs = now; lastCallbackMs = now; lastPictureMs = now
        pictures = 0
        probing = false // one asked for the capture before isn't reported here any more
        failedStarts = 0
        lookAgain()
    }

    /// It ended (stopped, or being started again).
    mutating func ended() { running = false }

    /// Starting a capture didn't finish in time. Several in a row: the service doesn't answer this engine any more.
    mutating func startTimedOut() -> Action {
        running = false
        failedStarts += 1
        return failedStarts >= Self.deadInARow ? .restartEngine("the capture didn't start \(failedStarts) times in a row") : .none
    }

    /// The capture called: with a picture, or to say that nothing changed.
    mutating func called(_ now: Int64, picture: Bool) {
        guard running else { return }
        lastCallbackMs = now
        guard picture else { return }
        lastPictureMs = now
        pictures += 1
        silentRestarts = 0
        if now - startedMs >= Self.healthyMs { dead = 0 }
        lookAgain()
    }

    private mutating func lookAgain() {
        before = nil
        changedAtMs = nil
        probes = 0
        failedProbes = 0
        nextProbeMs = 0
    }

    /// A snapshot asked for at `askedMs` (nil: it couldn't be taken).
    mutating func probed(_ now: Int64, askedMs: Int64, _ image: Data?) {
        probing = false
        guard running, askedMs >= startedMs else { return }
        guard let image else { failedProbes += 1; return }
        failedProbes = 0
        guard lastPictureMs < askedMs else { return } // a picture came since: it may not show what the picture did
        if let before, before != image, changedAtMs == nil { changedAtMs = now }
        if before == nil { before = image }
    }

    /// Every half a second or so. `asleep`: the display is, so there's nothing to capture. `inputMs`: when a viewer last
    /// clicked, scrolled or typed.
    mutating func tick(_ now: Int64, asleep: Bool, canProbe: Bool, inputMs input: Int64 = 0) -> Action {
        guard running else { return .none }
        if asleep {
            startedMs = now; lastCallbackMs = now; lastPictureMs = now
            lookAgain()
            return .none
        }
        if pictures == 0 {
            guard now - startedMs >= Self.firstPictureMs else { return .none }
            return died("no first picture in \((now - startedMs) / 1000) s")
        }
        if let changedAtMs, now - changedAtMs >= Self.settleMs {
            return died("the screen changed and no picture came for \(String(format: "%.1f", Double(now - lastPictureMs) / 1000)) s")
        }
        if (!canProbe || failedProbes >= 2), now - lastCallbackMs >= min(Self.silentMaxMs, Self.silentMs << Int64(min(silentRestarts, 3))) {
            running = false
            silentRestarts += 1
            return .restart("nothing from the capture for \((now - lastCallbackMs) / 1000) s")
        }
        if input > inputMs {
            inputMs = input
            probes = 0
            nextProbeMs = min(nextProbeMs, input + Self.probeGapsMs[0])
        }
        guard canProbe, !probing, changedAtMs == nil, now >= nextProbeMs,
              now - lastPictureMs >= (dead > 0 || pictures == 1 ? Self.stillAgainMs : Self.stillMs) else { return .none }
        let gap = dead > 0 && probes < Self.probesAgain ? Self.probeGapAgainMs : Self.probeGapsMs[min(probes, Self.probeGapsMs.count - 1)]
        nextProbeMs = now + gap
        probes += 1
        probing = true
        return .probe
    }

    private mutating func died(_ why: String) -> Action {
        running = false
        dead += 1
        return dead >= Self.deadInARow ? .restartEngine("\(why); \(dead) captures in a row") : .restart(why)
    }
}

import CoreGraphics
import CoreVideo
import XCTest
@testable import HeadroomKit

/// A capture that dies without an error is told from a still screen, and put right.
final class CaptureWatchdogTests: XCTestCase {
    private let a = Data([1]), b = Data([2])

    /// Runs the watchdog's clock every 100 ms, answering its snapshots with `screen` (nil: can't be taken), until `end`.
    private func run(_ w: inout CaptureWatchdog, from: Int64, to end: Int64, asleep: Bool = false, canProbe: Bool = true,
                     inputAt: Int64 = 0, pictureAt: (Int64) -> Bool = { _ in false }, idle: Bool = false, screen: (Int64) -> Data?) -> [(Int64, CaptureWatchdog.Action)] {
        var out: [(Int64, CaptureWatchdog.Action)] = []
        var t = from
        while t < end {
            if pictureAt(t) { w.called(t, picture: true) } else if idle { w.called(t, picture: false) }
            let action = w.tick(t, asleep: asleep, canProbe: canProbe, inputMs: t >= inputAt ? inputAt : 0)
            if action != .none { out.append((t, action)) }
            if action == .probe { w.probed(t + 90, askedMs: t, screen(t)) }
            if case .restart = action { return out }
            if case .restartEngine = action { return out }
            t += 100
        }
        return out
    }

    private func started(_ w: inout CaptureWatchdog, _ t: Int64, picture: Bool = true) {
        w.started(t)
        if picture { w.called(t + 20, picture: true) }
    }

    func testAStillScreenIsLeftAlone() {
        var w = CaptureWatchdog()
        started(&w, 0)
        let seen = run(&w, from: 100, to: 600_000, screen: { _ in self.a })
        XCTAssertTrue(seen.allSatisfy { $0.1 == .probe }, "\(seen.filter { $0.1 != .probe })")
        XCTAssertGreaterThan(seen.count, 3)
        XCTAssertLessThan(seen.count, 66, "a still screen is looked at more and more rarely")
        XCTAssertEqual(seen.first?.0, 400, "right after a capture's first picture: that's where they die")
    }

    func testAScreenThatChangesOnceAMinuteIsLeftAlone() {
        var w = CaptureWatchdog()
        started(&w, 0)
        // A clock: the picture of each change comes right as it happens.
        let seen = run(&w, from: 100, to: 300_000, pictureAt: { $0 % 60_000 == 0 }, screen: { Data([UInt8($0 / 60_000)]) })
        XCTAssertTrue(seen.allSatisfy { $0.1 == .probe })
    }

    func testDeadAfterItsFirstPicture() throws {
        var w = CaptureWatchdog()
        started(&w, 0)
        let seen = run(&w, from: 100, to: 60_000, screen: { Data([UInt8($0 / 1000)]) }) // changes every second
        guard case .restart(let why)? = seen.last?.1 else { return XCTFail("\(seen)") }
        XCTAssertLessThan(try XCTUnwrap(seen.last).0, 4500, why)
        XCTAssertEqual(w.dead, 1)
    }

    /// The same while the capture keeps saying "nothing changed".
    func testDeadWhileItSaysNothingChanged() {
        var w = CaptureWatchdog()
        started(&w, 0)
        let seen = run(&w, from: 100, to: 60_000, idle: true, screen: { Data([UInt8($0 / 1000)]) })
        guard case .restart? = seen.last?.1 else { return XCTFail("\(seen)") }
    }

    /// The usual way it's met: connected, a look at the still desktop, then a click whose result never shows.
    func testAClickOnAStillScreenShowsADeadCaptureAtOnce() throws {
        for click in [Int64(1000), 30_000, 300_000] {
            var w = CaptureWatchdog()
            started(&w, 0)
            let seen = run(&w, from: 100, to: 400_000, inputAt: click, screen: { $0 < click + 50 ? self.a : self.b })
            guard case .restart? = seen.last?.1 else { return XCTFail("\(click): \(seen.suffix(3))") }
            XCTAssertLessThan(try XCTUnwrap(seen.last).0, click + 2000, "clicked at \(click)")
        }
    }

    func testClicksThatChangeNothingAreNoReasonToHurry() {
        var w = CaptureWatchdog()
        started(&w, 0)
        var looks = 0
        for t in stride(from: Int64(100), to: 60_000, by: 100) { // a key held down in an app that ignores it
            let action = w.tick(t, asleep: false, canProbe: true, inputMs: t)
            guard action == .probe else { XCTAssertEqual(action, .none); continue }
            looks += 1
            w.probed(t + 90, askedMs: t, a)
        }
        XCTAssertLessThanOrEqual(looks, 60, "once a second at most")
    }

    /// A snapshot still on its way when its capture ended is never reported: the next capture is looked at all the same.
    func testASnapshotLostWithItsCaptureDoesNotBlindTheNext() {
        var w = CaptureWatchdog()
        started(&w, 0)
        XCTAssertEqual(w.tick(2000, asleep: false, canProbe: true), .probe)
        w.ended()
        started(&w, 2100)
        let seen = run(&w, from: 2200, to: 20_000, screen: { Data([UInt8($0 / 1000)]) })
        guard case .restart? = seen.last?.1 else { return XCTFail("\(seen)") }
    }

    func testAPictureOnItsWayIsWaitedFor() {
        var w = CaptureWatchdog()
        started(&w, 0)
        // The screen changes just before the snapshot at 3.4 s; its picture comes 300 ms after that.
        let seen = run(&w, from: 100, to: 20_000, pictureAt: { $0 == 3700 }, screen: { $0 < 3300 ? self.a : self.b })
        XCTAssertTrue(seen.contains { $0.0 == 3400 }, "\(seen)")
        XCTAssertTrue(seen.allSatisfy { $0.1 == .probe }, "\(seen)")
    }

    func testThreeDeadCapturesAskForTheEngine() {
        var w = CaptureWatchdog()
        var t: Int64 = 0
        var last: CaptureWatchdog.Action = .none
        for n in 1...3 {
            started(&w, t)
            let seen = run(&w, from: t + 100, to: t + 60_000, screen: { Data([UInt8(truncatingIfNeeded: $0 / 200)]) })
            last = seen.last!.1
            t = seen.last!.0 + 200
            if n < 3 { guard case .restart = last else { return XCTFail("\(n): \(last)") } }
        }
        guard case .restartEngine = last else { return XCTFail("\(last)") }
        XCTAssertLessThan(t, 11_000, "all of it within about ten seconds")
    }

    func testAHealthyCaptureForgetsTheDeadOnes() {
        var w = CaptureWatchdog()
        started(&w, 0)
        _ = run(&w, from: 100, to: 60_000, screen: { Data([UInt8($0 / 1000)]) })
        XCTAssertEqual(w.dead, 1)
        started(&w, 10_000)
        for t in stride(from: Int64(10_100), to: 45_000, by: 100) { w.called(t, picture: true) }
        XCTAssertEqual(w.dead, 0)
    }

    func testNoFirstPicture() {
        var w = CaptureWatchdog()
        started(&w, 0, picture: false)
        let seen = run(&w, from: 100, to: 60_000, screen: { _ in self.a })
        guard case .restart? = seen.last?.1 else { return XCTFail("\(seen)") }
        XCTAssertEqual(seen.last?.0, 5000)
    }

    func testAnAsleepDisplayHasNothingToShow() {
        var w = CaptureWatchdog()
        started(&w, 0, picture: false)
        XCTAssertTrue(run(&w, from: 100, to: 120_000, asleep: true, screen: { _ in self.a }).isEmpty)
        // Awake again: its first picture gets the usual time.
        XCTAssertTrue(run(&w, from: 120_000, to: 124_800, screen: { _ in self.a }).isEmpty)
    }

    /// Without snapshots (macOS 13, or they fail): silence alone gets it started again, more and more rarely.
    func testSilenceWithoutSnapshots() {
        var w = CaptureWatchdog()
        var at: [Int64] = [], t: Int64 = 0
        for _ in 0..<5 {
            w.started(t)
            w.called(t + 20, picture: false)
            w.called(t + 20, picture: true)
            let seen = run(&w, from: t + 100, to: t + 200_000, canProbe: false, screen: { _ in nil })
            guard case .restart? = seen.last?.1 else { return XCTFail("\(seen)") }
            at.append(seen.last!.0 - t)
            t = seen.last!.0 + 100
        }
        XCTAssertEqual(at.map { $0 / 1000 }, [10, 10, 10, 10, 10], "each brought a picture, so each starts afresh")
        XCTAssertEqual(w.dead, 0, "silence proves nothing, so it never asks for the engine")
    }

    func testStartsThatNeverFinish() {
        var w = CaptureWatchdog()
        XCTAssertEqual(w.startTimedOut(), .none)
        XCTAssertEqual(w.startTimedOut(), .none)
        guard case .restartEngine = w.startTimedOut() else { return XCTFail() }
    }

    func testEngineRestartsAreRare() {
        let now = 1_000_000.0
        XCTAssertTrue(EngineRestart.allowed(now, after: []))
        XCTAssertFalse(EngineRestart.allowed(now, after: [now - 300]))
        XCTAssertTrue(EngineRestart.allowed(now, after: [now - 700]))
        XCTAssertFalse(EngineRestart.allowed(now, after: [now - 3000, now - 6000, now - 9000, now - 12_000]))
        XCTAssertTrue(EngineRestart.allowed(now, after: [now - 90_000, now - 91_000, now - 92_000, now - 93_000]))
        XCTAssertTrue(EngineRestart.allowed(now, after: [now + 5000]), "a clock set back doesn't block it for good")
    }

    // ------------------------------------------------------------------ the source, with a pretend capture

    /// How many of a test's pretend captures run, and the most that ever did at once.
    private final class Tally { let running = Locked(0), most = Locked(0) }

    /// Sends `pictures` pictures, one every 20 ms, then nothing more. The screen it's of keeps changing.
    private final class PretendStream: DisplayStream {
        var onFrame: ((CVPixelBuffer?, Int64?) -> Void)?
        var onStopped: ((Error) -> Void)?
        let pictures: Int
        let startHangs: Bool
        let stopped = Locked(false), began = Locked(false)
        let tally: Tally
        init(_ tally: Tally, pictures: Int, startHangs: Bool = false) { self.tally = tally; self.pictures = pictures; self.startHangs = startHangs }
        func start() async throws {
            await RetiringStreams.settle()
            if startHangs { throw TimeLimitExceeded(what: "starting the capture", seconds: 0) }
            // As the real one: stopped before it began, it never starts.
            guard stopped.with({ if !$0 { began.with { $0 = true } }; return !$0 }) else { throw CancellationError() }
            let n = tally.running.with { $0 += 1; return $0 }
            tally.most.with { $0 = max($0, n) }
            Task {
                for _ in 0..<pictures where !stopped.get {
                    var pb: CVPixelBuffer?
                    CVPixelBufferCreate(nil, 64, 64, kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange, nil, &pb)
                    onFrame?(pb, nil)
                    try? await Task.sleep(nanoseconds: 20_000_000)
                }
            }
        }
        func update(_ m: MonitorInfo) async throws {}
        func stop() async {
            if stopped.with({ let was = $0; $0 = true; return was }) || !began.get { return }
            try? await Task.sleep(nanoseconds: 60_000_000) // a real one takes a moment
            tally.running.with { $0 -= 1 }
        }
        var canSnapshot: Bool { true }
        func snapshot() async -> Data? { withUnsafeBytes(of: Clock.nowMs / 100) { Data($0) } }
    }

    private func source(_ streams: [PretendStream], engine: @escaping (String) -> Bool = { _ in false }) -> (ScreenCaptureSource, Locked<Int>) {
        let m = MonitorInfo(id: "test", displayID: 0, name: "Test", bounds: CGRect(x: 0, y: 0, width: 64, height: 64),
                            width: 64, height: 64, primary: true, refreshHz: 60, scale: 1, rotation: 0, isTestPattern: false)
        let made = Locked(0)
        var around = ScreenCaptureSource.Surroundings()
        around.find = { _ in m }
        around.permitted = { true }
        around.asleep = { _ in false }
        around.lastInputMs = { 0 }
        around.checkMs = 50
        around.restartEngine = engine
        around.makeStream = { _, _ in made.with { n in defer { n += 1 }; return streams[min(n, streams.count - 1)] } }
        return (ScreenCaptureSource(monitor: m, around: around), made)
    }

    private func wait(_ seconds: Double, for done: () -> Bool) -> Bool {
        let until = Date().addingTimeInterval(seconds)
        while Date() < until { if done() { return true }; Thread.sleep(forTimeInterval: 0.02) }
        return done()
    }

    func testADeadCaptureIsReplaced() {
        let tally = Tally()
        let (s, made) = source([PretendStream(tally, pictures: 1), PretendStream(tally, pictures: 100_000)])
        s.start()
        XCTAssertTrue(wait(1) { s.frameVersion == 1 })
        XCTAssertEqual(s.status, .ok)
        XCTAssertTrue(wait(6) { s.frameVersion > 20 }, "pictures came again (\(s.frameVersion))")
        XCTAssertEqual(made.get, 2)
        XCTAssertEqual(tally.most.get, 1, "the next one waited until the dead one had stopped")
        s.stop()
        XCTAssertTrue(wait(1) { tally.running.get == 0 }, "and nothing is left running")
    }

    func testAnEngineWhoseCapturesAllDieIsRestarted() {
        let asked = Locked<String?>(nil)
        let (s, made) = source((0..<5).map { _ in PretendStream(Tally(), pictures: 1) }) { why in asked.with { $0 = why }; return true }
        s.start()
        defer { s.stop() }
        XCTAssertTrue(wait(12) { asked.get != nil })
        XCTAssertEqual(made.get, 3)
        XCTAssertEqual(s.frameVersion, 3, "each one's first picture was still shown")
    }

    func testStartsThatNeverFinishAskForTheEngine() {
        let asked = Locked<String?>(nil)
        let (s, _) = source([PretendStream(Tally(), pictures: 0, startHangs: true)]) { why in asked.with { $0 = why }; return true }
        s.start()
        defer { s.stop() }
        XCTAssertTrue(wait(6) { asked.get != nil })
        XCTAssertEqual(s.status, .unavailable)
    }

    func testAStopRightAfterTheStartLeavesNothingRunning() {
        let tally = Tally()
        for _ in 0..<20 {
            let (s, _) = source([PretendStream(tally, pictures: 100_000)])
            s.start()
            Thread.sleep(forTimeInterval: Double.random(in: 0...0.01))
            s.stop()
        }
        Thread.sleep(forTimeInterval: 0.3)
        XCTAssertEqual(tally.running.get, 0)
    }
}

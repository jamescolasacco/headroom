import CoreMedia
import XCTest
@testable import HeadroomKit

/// When the sound's capture is started again.
final class SoundWatchTests: XCTestCase {
    func testItStartsAtOnceAndStaysWhileSoundComes() {
        var w = SoundWatch()
        XCTAssertEqual(w.step(running: false, nowMs: 5), .start)
        w.started(100)
        for ms in stride(from: Int64(120), to: 60_000, by: 20) {
            w.heard(ms)
            XCTAssertEqual(w.step(running: true, nowMs: ms + 15), .none)
        }
    }

    func testOneThatGoesQuietIsReplaced() {
        var w = SoundWatch()
        w.started(0)
        w.heard(1000)
        XCTAssertEqual(w.step(running: true, nowMs: 2900), .none)
        XCTAssertEqual(w.step(running: true, nowMs: 3000), .replace)
        w.ended(3000)
        XCTAssertEqual(w.step(running: false, nowMs: 3000), .start)
    }

    func testOneThatNeverDeliversIsReplacedToo() {
        var w = SoundWatch()
        w.started(500)
        XCTAssertEqual(w.step(running: true, nowMs: 2400), .none)
        XCTAssertEqual(w.step(running: true, nowMs: 2500), .replace)
    }

    func testFailuresAreTriedAgainLessAndLessOften() {
        var w = SoundWatch(), now: Int64 = 0, tries = [Int64]()
        while now < 60_000 {
            if w.step(running: false, nowMs: now) == .start { tries.append(now); w.ended(now) }
            now += 250
        }
        XCTAssertEqual(tries.prefix(7), [0, 250, 750, 1750, 3750, 8750, 18_750])
        XCTAssertEqual(tries.last! - tries[tries.count - 2], 10_000)
    }

    func testAfterAGoodWhileTheNextTroubleIsAFirstOne() {
        var w = SoundWatch()
        for _ in 0..<5 { w.ended(0) }
        w.started(20_000)
        w.heard(25_000)
        w.ended(25_000)
        XCTAssertEqual(w.step(running: false, nowMs: 26_000), .none, "it hadn't worked for long")
        w.started(40_000)
        w.heard(50_000)
        w.ended(50_000)
        XCTAssertEqual(w.step(running: false, nowMs: 50_000), .start)
    }

    func testMediaTimesAreOnTheSameClock() {
        let before = Clock.nowUs
        let ns = CMTimeConvertScale(CMClockGetTime(CMClockGetHostTimeClock()), timescale: 1_000_000_000, method: .roundHalfAwayFromZero).value
        let after = Clock.nowUs
        XCTAssertGreaterThanOrEqual(Clock.us(uptimeNs: ns), before - 1)
        XCTAssertLessThanOrEqual(Clock.us(uptimeNs: ns), after + 1)
    }

    func testTheClockSaysWhenTheNextSampleIsDue() {
        var c = SampleClock()
        XCTAssertNil(c.nextUs)
        c.append(frames: 960, firstSampleUs: 1_000_000)
        XCTAssertEqual(c.nextUs, 1_020_000)
        c.append(frames: 480, firstSampleUs: nil)
        XCTAssertEqual(c.nextUs, 1_030_000)
        c.consume(frames: 1440)
        XCTAssertEqual(c.nextUs, 1_030_000)
    }
}

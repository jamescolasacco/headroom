import XCTest
@testable import HeadroomKit

/// A watch stream's flow control (WatchFlow; docs/PROTOCOL.md section 7): a session that can't control plays a little
/// behind live, so its frames queue for a moment rather than being skipped, and it gives way before control does.
final class WatchFlowTests: XCTestCase {
    func testFramesQueueWhileTheOldestOutstandingIsYoung() {
        var f = WatchFlow()
        XCTAssertTrue(f.canQueue(nowUs: 1_000_000))
        XCTAssertEqual(f.lagUs(nowUs: 1_000_000), 0)
        // Frames at 60 fps, none acknowledged yet (a busy path): they queue for up to 250 ms.
        for i in 0..<15 { f.sent(frameId: UInt32(i), captureUs: 1_000_000 + Int64(i) * 16_667) }
        XCTAssertTrue(f.canQueue(nowUs: 1_000_000 + 249_000))
        XCTAssertFalse(f.canQueue(nowUs: 1_000_000 + 251_000), "a quarter second behind: the frame rate gives way now")
        // An ack is cumulative: everything up to it arrived.
        f.acked(frameId: 9)
        XCTAssertEqual(f.outstanding.count, 5)
        XCTAssertEqual(f.lagUs(nowUs: 1_000_000 + 251_000), 251_000 - 10 * 16_667)
        XCTAssertTrue(f.canQueue(nowUs: 1_000_000 + 251_000))
    }

    func testAcksAcrossTheWrap() {
        var f = WatchFlow()
        f.sent(frameId: UInt32.max - 1, captureUs: 0)
        f.sent(frameId: UInt32.max, captureUs: 1)
        f.sent(frameId: 0, captureUs: 2)
        f.sent(frameId: 1, captureUs: 3)
        f.acked(frameId: 0)
        XCTAssertEqual(f.outstanding.map(\.frameId), [1])
        // An ack for a frame it never saw (dropped meanwhile) still clears everything before it.
        f.sent(frameId: 5, captureUs: 4)
        f.acked(frameId: 3)
        XCTAssertEqual(f.outstanding.map(\.frameId), [5])
    }

    func testDroppedFramesStopCounting() {
        var f = WatchFlow()
        for i in 0..<5 { f.sent(frameId: UInt32(i), captureUs: Int64(i) * 10_000) }
        f.dropped([2, 3, 4])
        XCTAssertEqual(f.outstanding.map(\.frameId), [0, 1])
        f.reset()
        XCTAssertTrue(f.outstanding.isEmpty)
    }

    func testItGivesWayBeforeControlDoes() {
        var f = WatchFlow()
        // 20 ms of queueing on the path: control (25 ms with audio priority) waits; a watch stream backs off.
        XCTAssertTrue(f.congested(nowUs: 0, queueDelayMs: 20, controlCongested: false))
        XCTAssertFalse(f.congested(nowUs: 0, queueDelayMs: 10, controlCongested: false))
        // A session in control on this computer is congested: back off whatever the path says.
        XCTAssertTrue(f.congested(nowUs: 0, queueDelayMs: 0, controlCongested: true))
        // Its own frames waiting 150 ms: the bitrate comes down before the frame rate has to.
        f.sent(frameId: 1, captureUs: 0)
        XCTAssertFalse(f.congested(nowUs: 140_000, queueDelayMs: 0, controlCongested: false))
        XCTAssertTrue(f.congested(nowUs: 160_000, queueDelayMs: 0, controlCongested: false))
        XCTAssertTrue(WatchFlow.congestionDelayMs < ClientSession.congestionDelayMs(priority: true))
    }

    func testTheTimedCursorMessage() {
        let b = Wire.cursorTimed(x: -5, y: 1080, visible: true, shapeId: 0xDEADBEEF, us: 1_234_567_890_123)
        XCTAssertEqual(b.count, 24)
        XCTAssertEqual(b[0], 0x06)
        XCTAssertEqual(b[1], 1)
        XCTAssertEqual(b.u32(at: 4), 0xDEADBEEF)
        XCTAssertEqual(Int32(bitPattern: b.u32(at: 8)), -5)
        XCTAssertEqual(Int32(bitPattern: b.u32(at: 12)), 1080)
        var us: UInt64 = 0
        for i in 0..<8 { us |= UInt64(b[16 + i]) << (8 * UInt64(i)) }
        XCTAssertEqual(Int64(bitPattern: us), 1_234_567_890_123)
    }
}

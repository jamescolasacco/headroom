import CoreGraphics
import CoreVideo
import XCTest
@testable import HeadroomKit

final class CaptureTests: XCTestCase {
    func testCursorShapesFollowViewerFIFO() {
        var cache = CursorShapeCache()
        func check(_ id: UInt32, full: Bool) {
            let shape = CursorShape(id: id, width: 1, height: 1, hotX: 0, hotY: 0, rgba: [UInt8(id), 2, 3, 255])
            let wanted = full
                ? Wire.cursorShapeMessage(id: id, w: 1, h: 1, hotX: 0, hotY: 0, rgba: shape.rgba)
                : Wire.cursorShapeMessage(id: id, w: 0, h: 0, hotX: 0, hotY: 0, rgba: nil)
            XCTAssertEqual(cache.message(for: shape), wanted, "shape \(id) expected full=\(full)")
        }
        for id in 0..<64 { check(UInt32(id), full: true) }
        check(0, full: false) // An ID-only reference must not promote the oldest shape.
        check(64, full: true)
        check(1, full: false)
        check(0, full: true) // The viewer evicted 0, and now evicts 1.
        check(1, full: true)
        check(0, full: false)
    }

    func testSyntheticDisplayPublishesFrames() throws {
        let display = MonitorInfo(id: "test", displayID: 0, name: "Test", bounds: CGRect(x: 0, y: 0, width: 640, height: 360),
                                  width: 640, height: 360, primary: true, refreshHz: 60, scale: 1, rotation: 0, isTestPattern: true)
        let source = TestPatternSource(monitor: display)
        let signal = source.subscribe()
        source.start()
        defer { source.stop(); source.unsubscribe(signal) }
        let deadline = Date().addingTimeInterval(3)
        while source.frameVersion < 3 && Date() < deadline { signal.wait(timeoutMs: 100) }
        let (image, version) = try XCTUnwrap(source.latestAndVersion)
        XCTAssertGreaterThanOrEqual(version, 3)
        XCTAssertEqual(CVPixelBufferGetWidth(image), 640)
        XCTAssertEqual(CVPixelBufferGetHeight(image), 360)
    }
}

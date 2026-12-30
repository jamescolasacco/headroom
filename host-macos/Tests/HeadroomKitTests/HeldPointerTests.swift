import CoreGraphics
import XCTest
@testable import HeadroomKit

/// Drags in apps that keep the pointer in place (knobs in music apps), and in those that leave it alone.
final class HeldPointerTests: XCTestCase {
    /// The computer: the pointer, and an app that sees each event a moment after it's posted.
    private struct Screen {
        /// What the app does with the pointer after an event at `p`; nil leaves it there.
        var app: (CGPoint) -> CGPoint? = { _ in nil }
        /// How long until the pointer shows an event, and until the app has moved it.
        var shownMs = 0.5, appMs = 2.0
        var changes: [(ms: Double, to: CGPoint)]
        var seen: [CGPoint] = []

        init(at p: CGPoint) { changes = [(-1000, p)] }

        mutating func post(_ p: CGPoint, _ ms: Double) {
            seen.append(p)
            changes.append((ms + shownMs, p))
            if let back = app(p) { changes.append((ms + appMs, back)) }
        }

        func pointer(_ ms: Double) -> CGPoint { changes.filter { $0.ms <= ms }.max { $0.ms < $1.ms }!.to }
    }

    private let start = CGPoint(x: 500, y: 400)

    /// The button goes down at `start`; the viewer's pointer then goes to each of `path`, one every `everyMs`.
    @discardableResult
    private func drag(_ screen: inout Screen, _ path: [CGPoint], everyMs: Double) -> (held: HeldPointer, up: CGPoint) {
        var held = HeldPointer(press: start, viewer: start, nowMs: 0)
        var now = 40.0
        func settle(_ held: inout HeldPointer, up: Bool = false) -> CGPoint {
            while true {
                let p = screen.pointer(now)
                let ms = held.wait(pointer: p, nowMs: now, up: up)
                if ms <= 0 { return p }
                now += held.captured ? ms : min(ms, 1)
            }
        }
        var due = now
        for to in path {
            now = max(now, due)
            due += everyMs
            let pointer = settle(&held)
            guard let m = held.move(viewer: to, inside: to, pointer: pointer) else { continue }
            screen.post(m.to, now)
            held.posted(m.to, nowMs: now)
        }
        let pointer = settle(&held, up: true)
        return (held, held.release(pointer: pointer))
    }

    /// From `start`, `n` steps of (dx, dy) each.
    private func path(_ legs: [(n: Int, dx: Double, dy: Double)]) -> [CGPoint] {
        var p = start, out = [CGPoint]()
        for leg in legs { for _ in 0..<leg.n { p.x += leg.dx; p.y += leg.dy; out.append(p) } }
        return out
    }

    /// A knob: how far each event moved the pointer, which then goes back.
    private func knob() -> Screen {
        var s = Screen(at: start)
        s.app = { _ in self.start }
        return s
    }

    private func turned(_ s: Screen) -> Double { s.seen.reduce(0) { $0 + (start.y - $1.y) } }

    func testAKnobTurnsAsFarAsTheViewerMoved() {
        for every in [4.0, 8.3, 16.7, 33] {
            var s = knob()
            let r = drag(&s, path([(30, 0, -2)]), everyMs: every)
            XCTAssertTrue(r.held.captured)
            XCTAssertEqual(turned(s), 60, accuracy: 0.001, "a move every \(every) ms")
            XCTAssertEqual(r.up, start, "the button goes up where the app keeps the pointer")
        }
    }

    func testDraggingBackTurnsTheKnobBack() {
        var s = knob()
        drag(&s, path([(20, 0, -3), (20, 0, 3)]), everyMs: 16.7)
        XCTAssertEqual(turned(s), 0, accuracy: 0.001)
        // From the turn on, no event goes the first way any more.
        XCTAssertFalse(s.seen.suffix(18).contains { $0.y < start.y })
    }

    func testASlowDragOfFractionsAddsUp() {
        var s = knob()
        drag(&s, path([(100, 0, -0.3)]), everyMs: 16.7)
        XCTAssertEqual(turned(s), 30, accuracy: 1.5)
        XCTAssertTrue(s.seen.dropFirst(5).allSatisfy { ($0.y - start.y).truncatingRemainder(dividingBy: 1) == 0 }, "whole points, as a mouse's")
    }

    func testAnOrdinaryDragFollowsTheViewerExactly() {
        for every in [1.0, 4, 8.3, 16.7] {
            var s = Screen(at: start)
            let way = path([(40, 2.25, 1.5), (10, -3, 0)])
            let r = drag(&s, way, everyMs: every)
            XCTAssertFalse(r.held.captured)
            XCTAssertEqual(s.seen, way)
            XCTAssertEqual(r.up, way.last)
        }
    }

    func testAPointerThatShowsUpLateIsNotTakenForTheAppsDoing() {
        var s = Screen(at: start)
        s.shownMs = 25 // the window server missed a frame
        let way = path([(30, 5, 0)])
        let r = drag(&s, way, everyMs: 8.3)
        XCTAssertFalse(r.held.captured)
        XCTAssertEqual(r.up, way.last)
    }

    func testAPointerRoundedByTheSystemCountsAsWhereWePutIt() {
        var s = Screen(at: start)
        s.app = { CGPoint(x: $0.x.rounded(.down), y: $0.y.rounded(.down)) }
        let r = drag(&s, path([(30, 1.7, 0.9)]), everyMs: 16.7)
        XCTAssertFalse(r.held.captured)
    }

    func testAPointerWrappedAtAnEdgeGoesOnFromThere() {
        // 3D apps move the pointer to the other side of the view when it reaches an edge.
        var s = Screen(at: start)
        s.app = { $0.x > 600 ? CGPoint(x: $0.x - 200, y: $0.y) : nil }
        drag(&s, path([(60, 5, 0)]), everyMs: 16.7)
        var moved = 0.0, at = start.x
        for p in s.seen {
            if p.x < at - 100 { at -= 200 } // it was moved to the other side in between
            moved += Double(p.x - at)
            at = p.x
        }
        XCTAssertEqual(moved, 300, accuracy: 0.001)
        XCTAssertTrue(s.seen.allSatisfy { $0.x <= 606 })
    }

    func testOutsideTheScreenOnlyTheMotionCounts() {
        // Up past the top edge: an ordinary drag stops there; a knob goes on turning.
        var held = HeldPointer(press: CGPoint(x: 10, y: 3), viewer: CGPoint(x: 10, y: 3), nowMs: 0)
        XCTAssertEqual(held.wait(pointer: CGPoint(x: 10, y: 3), nowMs: 20), 0)
        XCTAssertEqual(held.move(viewer: CGPoint(x: 10, y: -5), inside: CGPoint(x: 10, y: 0), pointer: CGPoint(x: 10, y: 3)),
                       .init(to: CGPoint(x: 10, y: 0), dx: 0, dy: -3))
        held.posted(CGPoint(x: 10, y: 0), nowMs: 20)
        XCTAssertEqual(held.wait(pointer: CGPoint(x: 10, y: 3), nowMs: 60), 0)
        XCTAssertTrue(held.captured)
        XCTAssertEqual(held.move(viewer: CGPoint(x: 10, y: -9), inside: CGPoint(x: 10, y: 0), pointer: CGPoint(x: 10, y: 3)),
                       .init(to: CGPoint(x: 10, y: -1), dx: 0, dy: -4))
    }

    func testAQuickFlickEndsWhereTheAppPutThePointer() {
        var s = knob()
        let r = drag(&s, [CGPoint(x: 500, y: 390)], everyMs: 8)
        XCTAssertTrue(r.held.captured)
        XCTAssertEqual(r.up, start)
        XCTAssertEqual(turned(s), 10)
    }

    /// Pressed and let go before the pointer has got there: both at the same place, and no wait.
    func testAClickGoesUpWhereItWentDown() {
        var held = HeldPointer(press: start, viewer: start, nowMs: 0)
        let elsewhere = CGPoint(x: 100, y: 100)
        for ms in [0.1, 20, 100] {
            XCTAssertEqual(held.wait(pointer: elsewhere, nowMs: ms, up: true), 0)
            XCTAssertFalse(held.captured)
            XCTAssertEqual(held.release(pointer: elsewhere), start)
        }
    }

    func testAClickDoesNothingElse() {
        var s = Screen(at: start)
        let r = drag(&s, [], everyMs: 8)
        XCTAssertFalse(r.held.captured)
        XCTAssertEqual(r.up, start)
        XCTAssertEqual(s.seen, [])
    }
}

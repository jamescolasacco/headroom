import CoreGraphics
import Foundation

/// The pointer while a button is held, for apps that keep it in place during a drag.
///
/// Music apps do that with their knobs (Ableton Live, many plug-ins) and 3D apps with their value fields: they read how
/// far each event moved the pointer, then put it back where it was. That works with a mouse, which only says how far it
/// moved. A viewer says where its pointer *is*: 40 points from the knob, every further event counted those 40 points
/// again, so a small drag ran away, and dragging back kept turning the knob the first way until the viewer's pointer was
/// over it again.
///
/// So while a button is held, the pointer is compared with where our last event left it. Once something else has moved
/// it, the rest of the drag goes the way a mouse's would: from where the pointer is, by as far as the viewer's moved.
/// Pure state (unit-tested); InputInjector reads the pointer and posts the events.
struct HeldPointer {
    struct Move: Equatable {
        var to: CGPoint
        /// How far it goes (the event's deltas), whole points.
        var dx: CGFloat, dy: CGFloat
    }

    /// The pointer can trail the event we just posted: where it is counts only once it has had this long. Two frames, as
    /// the window server can miss one when it's busy; a pointer that's where we put it is never waited for.
    static let settleMs = 32.0
    /// Between two moves of a pointer the app keeps in place, at a common mouse's rate (125 a second): the app gets to
    /// put it back in between. Moves that arrive meanwhile are taken together.
    static let paceMs = 8.0
    /// The pointer counts as where we put it within this many points (macOS rounds, and stops at the screen's edge).
    static let slack = 1.5

    /// The app keeps the pointer in place: for the rest of this drag only the viewer's motion counts.
    private(set) var captured = false

    private let press: CGPoint
    private var last: CGPoint
    private var lastMs: Double
    /// Where the viewer has its pointer: may be outside the screen (only the motion counts then).
    private var viewer: CGPoint
    /// Motion not posted yet: a slow finger moves a fraction of a point at a time, and apps count whole ones.
    private var rest = CGPoint.zero

    init(press: CGPoint, viewer: CGPoint, nowMs: Double) {
        self.press = press
        self.viewer = viewer
        last = press
        lastMs = nowMs
    }

    /// How long to wait before the pointer's position can be used (0: now). It's read again after that. `up`: for the
    /// button going up, which can follow the last move at once: the app gets the same moment to put the pointer back.
    mutating func wait(pointer: CGPoint, nowMs: Double, up: Bool = false) -> Double {
        // A click: nothing moved, so it goes up where it went down, even if the pointer hasn't got there yet.
        if up, !captured, last == press { return 0 }
        let pace = lastMs + Self.paceMs - nowMs
        if captured || up, pace > 0 { return pace }
        if captured { return 0 }
        // Back where the button went down: that tells even a move of a point from no move.
        let back = Self.distance(pointer, press) <= 0.5 && Self.distance(last, press) >= 1
        if Self.distance(pointer, last) <= Self.slack, !back { return 0 }
        let left = lastMs + Self.settleMs - nowMs
        if left > 0 { return left }
        captured = true
        return 0
    }

    /// The event for the viewer's next position, once `wait` says 0 for `pointer`. `inside`: the same position, kept on
    /// the screen. Nil when there's nothing to post.
    mutating func move(viewer to: CGPoint, inside: CGPoint, pointer: CGPoint) -> Move? {
        let from = viewer
        viewer = to
        guard captured else {
            guard inside != last else { return nil }
            return Move(to: inside, dx: (inside.x - last.x).rounded(), dy: (inside.y - last.y).rounded())
        }
        rest.x += to.x - from.x
        rest.y += to.y - from.y
        let dx = rest.x.rounded(.towardZero), dy = rest.y.rounded(.towardZero)
        guard dx != 0 || dy != 0 else { return nil }
        rest.x -= dx
        rest.y -= dy
        return Move(to: CGPoint(x: pointer.x + dx, y: pointer.y + dy), dx: dx, dy: dy)
    }

    /// An event went out that leaves the pointer at `p`.
    mutating func posted(_ p: CGPoint, nowMs: Double) {
        last = p
        lastMs = nowMs
    }

    /// Where the button goes up, once `wait` says 0 for `pointer`.
    func release(pointer: CGPoint) -> CGPoint { captured ? pointer : last }

    private static func distance(_ a: CGPoint, _ b: CGPoint) -> CGFloat { hypot(a.x - b.x, a.y - b.y) }
}

import Foundation

/// A watch stream's flow control (docs/PROTOCOL.md section 7): a session that can't control plays a little behind
/// live, so its frames queue for a moment instead of being skipped. (The Windows host's WatchFlow.cs is the same.)
///
/// - Frames queue while the oldest one outstanding (handed to the transport, not yet acknowledged) is under 250 ms old:
///   the viewer's delay rides that out, and the bitrate comes down first (`congested`) rather than the frame rate.
/// - Frames still unsent 500 ms after capture are dropped and the next frame is a keyframe: the viewer is jumping back
///   to live anyway, and sending them would only hold up what's live.
/// - It gives way before the person in control does: congestion counts from 15 ms of queueing on the path (control
///   waits for 25 ms with audio priority, 60 without), from 150 ms of frames outstanding, and whenever a session in
///   control on this computer is congested. It climbs back only after 4 s of calm (control: 2 s).
struct WatchFlow {
    static let queueLagUs: Int64 = 250_000
    static let dropAfterUs: Int64 = 500_000
    static let congestedLagUs: Int64 = 150_000
    static let congestionDelayMs: Double = 15
    static let calmBeforeUpUs: Int64 = 4_000_000
    static let maxOutstanding = 90

    /// Frames handed to the transport and not acknowledged yet, oldest first.
    private(set) var outstanding: [(frameId: UInt32, captureUs: Int64)] = []

    mutating func reset() { outstanding.removeAll() }

    mutating func sent(frameId: UInt32, captureUs: Int64) {
        outstanding.append((frameId, captureUs))
        if outstanding.count > Self.maxOutstanding * 2 { outstanding.removeFirst(outstanding.count - Self.maxOutstanding * 2) }
    }

    /// Acks are cumulative: this frame and everything sent before it arrived.
    mutating func acked(frameId: UInt32) {
        guard let i = outstanding.firstIndex(where: { $0.frameId == frameId }) else {
            outstanding.removeAll { Int32(bitPattern: $0.frameId &- frameId) <= 0 }
            return
        }
        outstanding.removeFirst(i + 1)
    }

    mutating func dropped(_ ids: [UInt32]) {
        guard !ids.isEmpty else { return }
        let gone = Set(ids)
        outstanding.removeAll { gone.contains($0.frameId) }
    }

    /// How long the oldest outstanding frame has been on its way (µs; none: 0).
    func lagUs(nowUs: Int64) -> Int64 { outstanding.first.map { max(0, nowUs - $0.captureUs) } ?? 0 }

    /// Another frame may queue behind the ones on their way.
    func canQueue(nowUs: Int64) -> Bool { lagUs(nowUs: nowUs) < Self.queueLagUs && outstanding.count < Self.maxOutstanding }

    /// The bitrate should come down (with what the path's queue says, and whether control on this computer is congested).
    func congested(nowUs: Int64, queueDelayMs: Double, controlCongested: Bool) -> Bool {
        controlCongested || queueDelayMs > Self.congestionDelayMs || lagUs(nowUs: nowUs) > Self.congestedLagUs
    }
}

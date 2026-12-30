import CoreGraphics
import CoreMedia
import CoreVideo
import Foundation
import ScreenCaptureKit

/// One capture of a display, from its start until it has really stopped. ScreenCaptureSource runs one at a time; tests
/// give it their own.
protocol DisplayStream: AnyObject {
    /// Called for every picture (`image`), and for every "nothing changed" (nil).
    var onFrame: ((_ image: CVPixelBuffer?, _ capturedUs: Int64?) -> Void)? { get set }
    /// The capture ended by itself.
    var onStopped: ((Error) -> Void)? { get set }
    /// Throws TimeLimitExceeded if the capture service doesn't answer.
    func start() async throws
    func update(_ m: MonitorInfo) async throws
    /// Returns once it has stopped (or won't say so in time).
    func stop() async
    /// A small picture of the display taken another way, to check whether it changed. Nil: it couldn't be taken.
    func snapshot() async -> Data?
    var canSnapshot: Bool { get }
}

struct TimeLimitExceeded: Error, CustomStringConvertible {
    let what: String
    let seconds: Double
    var description: String { "\(what) took over \(Int(seconds)) s" }
}

/// `work`, but no longer than `seconds`: ScreenCaptureKit's calls answer through another process and can stay without an
/// answer for good. What it does after that is its own (`work` isn't stopped, only no longer waited for).
func withTimeLimit<T>(_ what: String, _ seconds: Double, _ work: @escaping () async throws -> T) async throws -> T {
    let waiting = Locked<CheckedContinuation<T, Error>?>(nil)
    func answer(_ r: Result<T, Error>) { waiting.with { c in defer { c = nil }; return c }?.resume(with: r) }
    return try await withCheckedThrowingContinuation { c in
        waiting.with { $0 = c }
        Task(priority: .userInitiated) {
            do { answer(.success(try await work())) } catch { answer(.failure(error)) }
        }
        DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + seconds) {
            answer(.failure(TimeLimitExceeded(what: what, seconds: seconds)))
        }
    }
}

/// ScreenCaptureKit streams on their way out. Each is kept until its stop is done: let go of earlier, its program end
/// is gone while the system still sends to it. The next one starts once they're out of the way.
enum RetiringStreams {
    private static let streams = Locked<[ObjectIdentifier: AnyObject]>([:])

    static func retire(_ s: AnyObject, _ stop: @escaping () async -> Void) {
        streams.with { $0[ObjectIdentifier(s)] = s }
        Task(priority: .userInitiated) {
            await stop()
            streams.with { $0[ObjectIdentifier(s)] = nil }
        }
    }

    /// Waits until they have all stopped, but not longer than `seconds`.
    static func settle(_ seconds: Double = 1.5) async {
        let until = Clock.nowMs + Int64(seconds * 1000)
        while streams.with({ !$0.isEmpty }), Clock.nowMs < until { try? await Task.sleep(nanoseconds: 5_000_000) }
    }
}

/// The real one: ScreenCaptureKit, straight into NV12 (BT.709, video range) IOSurfaces that the encoder takes without a
/// CPU copy.
final class ScreenCaptureStream: NSObject, DisplayStream, SCStreamOutput, SCStreamDelegate {
    var onFrame: ((CVPixelBuffer?, Int64?) -> Void)?
    var onStopped: ((Error) -> Void)?
    private let display: CGDirectDisplayID
    private let monitor: Locked<MonitorInfo>
    private let queue: DispatchQueue
    private let filter = Locked<SCContentFilter?>(nil)
    private let stream = Locked<SCStream?>(nil)
    private let stopping = Locked(false)

    init(_ m: MonitorInfo, queue: DispatchQueue) {
        display = m.displayID
        monitor = Locked(m)
        self.queue = queue
        super.init()
    }

    enum StartError: Error { case notShareable }

    func start() async throws {
        let m = monitor.get
        try await withTimeLimit("starting the capture", 8) { [self] in
            await RetiringStreams.settle()
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
            guard let d = content.displays.first(where: { $0.displayID == display }) else { throw StartError.notShareable }
            let f = SCContentFilter(display: d, excludingWindows: [])
            let s = SCStream(filter: f, configuration: Self.configuration(for: m), delegate: self)
            try s.addStreamOutput(self, type: .screen, sampleHandlerQueue: queue)
            filter.with { $0 = f }
            stream.with { $0 = s }
            if stopping.get {
                stream.with { $0 = nil } // `stop` may have come before there was one
                throw CancellationError()
            }
            try await s.startCapture()
            // Given up on meanwhile (it took too long): it must not run on unseen.
            if stopping.get { try? await s.stopCapture() }
        }
    }

    func update(_ m: MonitorInfo) async throws {
        monitor.with { $0 = m }
        guard let s = stream.get else { return }
        try await withTimeLimit("changing the capture", 5) { try await s.updateConfiguration(Self.configuration(for: m)) }
    }

    func stop() async {
        stopping.with { $0 = true }
        guard let s = stream.get else { return }
        do {
            try await withTimeLimit("stopping the capture", 8) { try await s.stopCapture() }
        } catch let e as TimeLimitExceeded {
            Log.warn("capture", "\(e)")
        } catch {} // it had stopped by itself, or never started
        try? s.removeStreamOutput(self, type: .screen)
        stream.with { $0 = nil }
    }

    var canSnapshot: Bool { if #available(macOS 14.0, *) { return true } else { return false } }

    func snapshot() async -> Data? {
        guard #available(macOS 14.0, *), let f = filter.get else { return nil }
        let m = monitor.get
        return try? await withTimeLimit("a snapshot", 3) {
            let c = SCStreamConfiguration()
            // Small, but large enough that a changed letter or a moving spinner still changes a pixel.
            c.width = min(m.width, 960)
            c.height = max(1, c.width * m.height / max(1, m.width))
            c.showsCursor = false // as in the capture: the pointer moving isn't a change it would report
            let image = try await SCScreenshotManager.captureImage(contentFilter: f, configuration: c)
            return image.dataProvider?.data as Data?
        }
    }

    static func configuration(for m: MonitorInfo) -> SCStreamConfiguration {
        let c = SCStreamConfiguration()
        c.width = m.width
        c.height = m.height
        c.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
        c.colorMatrix = CGDisplayStream.yCbCrMatrix_ITU_R_709_2
        c.colorSpaceName = CGColorSpace.sRGB
        c.showsCursor = false
        c.scalesToFit = false
        // Up to the display's refresh rate; each viewer's pipeline applies its own cap.
        let fps = max(30, min(240, Int(m.refreshHz.rounded())))
        c.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(fps))
        c.queueDepth = 6
        if #available(macOS 14.0, *) {
            c.captureResolution = .best
            c.ignoreShadowsDisplay = false
            c.presenterOverlayPrivacyAlertSetting = .never
        }
        return c
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sb: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, sb.isValid, !stopping.get else { return }
        guard let atts = CMSampleBufferGetSampleAttachmentsArray(sb, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
              let raw = atts.first?[.status] as? Int, SCFrameStatus(rawValue: raw) == .complete, let pb = CMSampleBufferGetImageBuffer(sb) else {
            // .idle = nothing changed (no image); .blank/.suspended = display asleep or capture paused.
            onFrame?(nil, nil)
            return
        }
        onFrame?(pb, Self.capturedUs(sb))
    }

    /// When the screen looked like this frame, on Clock's µs: its presentation time is on the host clock, as the sound's
    /// is (AudioService), so picture and sound captured together carry the same time. Nil if it makes no sense.
    static func capturedUs(_ sb: CMSampleBuffer) -> Int64? {
        let pts = CMSampleBufferGetPresentationTimeStamp(sb)
        guard pts.isNumeric else { return nil }
        let age = CMTimeConvertScale(CMTimeSubtract(CMClockGetTime(CMClockGetHostTimeClock()), pts), timescale: 1_000_000, method: .roundHalfAwayFromZero)
        guard age.isNumeric, age.value > -50_000, age.value < 1_000_000 else { return nil }
        return Clock.nowUs - max(0, age.value)
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        guard !stopping.get else { return }
        onStopped?(error)
    }
}
